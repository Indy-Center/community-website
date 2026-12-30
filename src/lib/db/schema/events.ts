import { relations, sql } from 'drizzle-orm';
import { sqliteTable, index } from 'drizzle-orm/sqlite-core';
import { text } from 'drizzle-orm/sqlite-core';
import { integer } from 'drizzle-orm/sqlite-core';
import { usersTable } from './users';
// Relative, not $lib: drizzle-kit loads this file without SvelteKit's aliases
import { BookingErrorKind } from '../../bookingErrors';

export type Event = typeof eventsTable.$inferSelect;

export const eventsTable = sqliteTable('events', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	type: text('type').notNull(),
	rosterType: text('roster_type', { enum: ['open', 'assigned', 'none'] })
		.notNull()
		.default('none'),
	bannerUrl: text('banner_url'),
	// The airports it is at, by FAA identifier, for the library's airport pages
	airports: text('airports', { mode: 'json' })
		.notNull()
		.default(sql`'[]'`)
		.$type<string[]>(),
	description: text('description').notNull(),
	startTime: integer('start_time', { mode: 'timestamp' }).notNull(),
	endTime: integer('end_time', { mode: 'timestamp' }).notNull(),
	isPublished: integer('is_published', { mode: 'boolean' }).notNull().default(false),
	isRosterPublished: integer('is_roster_published', { mode: 'boolean' }).notNull().default(false),
	// On an event with no roster: whether its page links controllers to /bookings, at its hours
	bookingLink: integer('booking_link', { mode: 'boolean' }).notNull().default(false),
	createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
	updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`)
});

export const eventPositionsTable = sqliteTable(
	'event_positions',
	{
		eventId: text('event_id').notNull(),
		position: text('position').notNull(),
		userId: text('filled_by_user_id'),
		// Set when the holder is a student training on the position: the mentor or instructor
		// monitoring them. Null for a controller certified on it.
		monitorUserId: text('monitor_user_id'),
		// Set when the position is split into shifts: this row is one of them, with its own hours.
		// All null when the row is the position for the whole event.
		shiftId: text('shift_id'),
		shiftStart: integer('shift_start', { mode: 'timestamp' }),
		shiftEnd: integer('shift_end', { mode: 'timestamp' }),
		requiredCertifications: text('required_certifications', { mode: 'json' })
			.notNull()
			.default(sql`'[]'`)
			.$type<string[]>(),
		requiredEndorsements: text('required_endorsements', { mode: 'json' })
			.notNull()
			.default(sql`'[]'`)
			.$type<string[]>(),
		createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
		updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`)
	},
	(table) => [index('event_positions_event_id_position_idx').on(table.eventId, table.position)]
);

export type EventBriefing = typeof eventBriefingsTable.$inferSelect;

// An event's briefing for Discord: a draft the events team is writing, or the post that went out,
// kept so roster changes can edit it
export const eventBriefingsTable = sqliteTable('event_briefings', {
	eventId: text('event_id').primaryKey(),
	text: text('text').notNull(),
	briefUrl: text('brief_url'),
	// When and where controllers are briefed before the event: both set, or both null for none
	briefingTime: integer('briefing_time', { mode: 'timestamp' }),
	briefingPlace: text('briefing_place'),
	// Larry's messages, in order: the briefing first, then any the roster overflowed into. Empty
	// for a draft.
	messageIds: text('message_ids', { mode: 'json' }).notNull().$type<string[]>(),
	// When it was first posted; null while it's a draft
	sentAt: integer('sent_at', { mode: 'timestamp' }),
	updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull()
});

export type EventBookingProblem = typeof eventBookingProblemsTable.$inferSelect;

// A roster position the booking system couldn't book, cancel or move, for the events team to pass
// to the tech team. Cleared when that position next syncs, or when a manager dismisses it.
export const eventBookingProblemsTable = sqliteTable(
	'event_booking_problems',
	{
		id: text('id').primaryKey(),
		eventId: text('event_id').notNull(),
		positionId: text('position_id').notNull(),
		// The position's callsign, when it could be worked out
		callsign: text('callsign'),
		cid: text('cid').notNull(),
		// The shift it was for, when the position is split into shifts
		shiftId: text('shift_id'),
		shiftStart: integer('shift_start', { mode: 'timestamp' }),
		shiftEnd: integer('shift_end', { mode: 'timestamp' }),
		action: text('action', { enum: ['book', 'cancel', 'move'] }).notNull(),
		// Which kind of failure it was (BookingErrorKind); 'unknown' for problems kept before kinds
		kind: text('kind').$type<BookingErrorKind>().notNull().default(BookingErrorKind.UNKNOWN),
		// What went wrong, as the booking system (or the site) put it
		message: text('message').notNull(),
		createdAt: integer('created_at', { mode: 'timestamp' }).notNull()
	},
	(table) => [index('event_booking_problems_event_id_idx').on(table.eventId)]
);

export type EventPositionLogEntry = typeof eventPositionLogTable.$inferSelect;

// Who took or gave up each roster position, and when: a controller signing up or withdrawing
// themselves, or a manager assigning or removing them (`byUserId` says which). Kept for the
// event's managers, and removed with the event.
export const eventPositionLogTable = sqliteTable(
	'event_position_log',
	{
		id: text('id').primaryKey(),
		eventId: text('event_id').notNull(),
		positionId: text('position_id').notNull(),
		// The controller who took or left the position
		userId: text('user_id').notNull(),
		// The shift's hours, when the position is split into shifts
		shiftStart: integer('shift_start', { mode: 'timestamp' }),
		shiftEnd: integer('shift_end', { mode: 'timestamp' }),
		action: text('action', { enum: ['selected', 'deselected'] }).notNull(),
		// Who made the change: the controller themselves, or a manager
		byUserId: text('by_user_id'),
		// Milliseconds, so a swap's two entries (and quick changes) keep their order
		createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
	},
	(table) => [index('event_position_log_event_id_idx').on(table.eventId)]
);

export const eventPositionLogRelations = relations(eventPositionLogTable, ({ one }) => ({
	user: one(usersTable, {
		fields: [eventPositionLogTable.userId],
		references: [usersTable.id]
	}),
	by: one(usersTable, {
		fields: [eventPositionLogTable.byUserId],
		references: [usersTable.id]
	})
}));

export const eventRelations = relations(eventsTable, ({ many }) => ({
	positions: many(eventPositionsTable),
	positionRequests: many(eventPositionRequestsTable)
}));

export const eventPositionRequestsTable = sqliteTable('event_position_requests', {
	id: text('id').primaryKey(),
	eventId: text('event_id').notNull(),
	userId: text('user_id').notNull(),
	comments: text('comments'),
	createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`)
});

export const eventPositionRelations = relations(eventPositionsTable, ({ one }) => ({
	event: one(eventsTable, {
		fields: [eventPositionsTable.eventId],
		references: [eventsTable.id]
	}),
	user: one(usersTable, {
		fields: [eventPositionsTable.userId],
		references: [usersTable.id],
		relationName: 'holder'
	}),
	monitor: one(usersTable, {
		fields: [eventPositionsTable.monitorUserId],
		references: [usersTable.id],
		relationName: 'monitor'
	})
}));

export const eventPositionRequestRelations = relations(eventPositionRequestsTable, ({ one }) => ({
	event: one(eventsTable, {
		fields: [eventPositionRequestsTable.eventId],
		references: [eventsTable.id]
	}),
	user: one(usersTable, {
		fields: [eventPositionRequestsTable.userId],
		references: [usersTable.id]
	})
}));
