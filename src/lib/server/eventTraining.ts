import { and, eq, gt, lt, ne, not, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { eventPositionsTable, eventsTable, type Event } from '$lib/db/schema/events';
import { vatsimControllersTable } from '$lib/db/schema/vatsimControllers';
import type { Database } from '$lib/server/db';
import { memberName } from '$lib/members';
import { overlapping, seconds } from '$lib/server/eventSlots';
import type { CmsPosition } from '$lib/types/bookings';
import { isMentor } from '$lib/utils/bookings';
import { certifiedPositionIds, type Held } from '$lib/utils/eventSignUp';
import { shiftMove, slotHours, type Hours, type Slot } from '$lib/utils/shifts';

// Training on an event roster: a mentor or instructor on the events team can put a student on a
// position they aren't certified for, with a mentor or instructor monitoring them. A monitor has
// one student at a time, across every event and shift whose hours overlap. The position is then booked as
// training rather than as an event booking (see eventBookings).

/** A mentor or instructor, as the monitor list shows them. `id` is their site account's. */
export type Mentor = { id: string; name: string };

/** Everyone who may monitor a student: rostered mentors and instructors who have signed in here. */
export async function readMentors(db: Database): Promise<Mentor[]> {
	const rows = await db.query.vatsimControllersTable.findMany({
		columns: { cid: true, firstName: true, lastName: true, namePrivacy: true, roles: true },
		with: { user: { columns: { id: true, preferredName: true } } }
	});
	return rows
		.flatMap((row) =>
			row.user && isMentor(row.roles)
				? [{ id: row.user.id, name: memberName({ ...row, preferredName: row.user.preferredName }) }]
				: []
		)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether this member is a rostered mentor or instructor. */
export async function readIsMentor(db: Database, user: App.Locals['user']) {
	if (user?.membership !== 'controller') return false;
	const row = await db.query.vatsimControllersTable.findFirst({
		where: eq(vatsimControllersTable.cid, user.cid),
		columns: { roles: true }
	});
	return isMentor(row?.roles ?? []);
}

/**
 * Whether these credentials cover a position on a manager's roster. One the catalogue doesn't list
 * has no known requirements, so it is left to the manager; members can't sign up for those.
 */
export const coversPosition = (catalogue: CmsPosition[], held: Held, positionId: string) =>
	!catalogue.some((position) => position.id === positionId) ||
	certifiedPositionIds(catalogue, held ?? { certification: null, endorsements: [] }).includes(
		positionId
	);

const other = alias(eventPositionsTable, 'other_position');

// When another slot runs, joined to its event: its shift, or the whole event
const otherStart = sql`coalesce(${other.shiftStart}, ${eventsTable.startTime})`;
const otherEnd = sql`coalesce(${other.shiftEnd}, ${eventsTable.endTime})`;
const hasRoster = ne(eventsTable.rosterType, 'none');

/**
 * True, in a position's update, when `monitorUserId` has no student on any other slot during
 * this one. Part of the update itself, so two managers at once can't give a monitor two students.
 */
export const monitorIsFree = (db: Database, event: Event, slot: Slot, monitorUserId: string) =>
	notExists(
		db
			.select({ position: other.position })
			.from(other)
			.innerJoin(eventsTable, eq(eventsTable.id, other.eventId))
			.where(
				and(
					eq(other.monitorUserId, monitorUserId),
					or(
						ne(other.eventId, event.id),
						ne(other.position, slot.position),
						// A null shift ID isn't equal to anything in SQL, so it's matched by coalescing
						not(eq(sql`coalesce(${other.shiftId}, '')`, slot.shiftId ?? ''))
					),
					hasRoster,
					overlapping(otherStart, otherEnd, slotHours(slot, event))
				)
			)
	);

/** Another event where this monitor has a student during `hours`, if any. */
export async function findBusyMonitor(
	db: Database,
	eventId: string,
	monitorUserId: string,
	hours: Hours
) {
	const [busy] = await db
		.select({ eventName: eventsTable.name })
		.from(other)
		.innerJoin(eventsTable, eq(eventsTable.id, other.eventId))
		.where(
			and(
				eq(other.monitorUserId, monitorUserId),
				ne(other.eventId, eventId),
				hasRoster,
				overlapping(otherStart, otherEnd, hours)
			)
		)
		.limit(1);
	return busy;
}

/**
 * The first other event that one of this event's monitors would have a student at too, were this
 * event held at `hours`, its shifts following as `shiftMove` says. Undefined when there is none.
 */
export async function findMonitorClash(db: Database, event: Event, hours: Hours) {
	const eventId = event.id;
	const move = shiftMove(event, hours) / 1000;
	const { shiftStart, shiftEnd } = eventPositionsTable;
	const start = sql`coalesce(${shiftStart} + ${move}, ${seconds(hours.startTime)})`;
	const end = sql`coalesce(${shiftEnd} + ${move}, ${seconds(hours.endTime)})`;
	const [clash] = await db
		.select({ monitorUserId: other.monitorUserId, eventName: eventsTable.name })
		.from(eventPositionsTable)
		.innerJoin(
			other,
			and(eq(other.monitorUserId, eventPositionsTable.monitorUserId), ne(other.eventId, eventId))
		)
		.innerJoin(eventsTable, eq(eventsTable.id, other.eventId))
		.where(
			and(
				eq(eventPositionsTable.eventId, eventId),
				hasRoster,
				lt(otherStart, end),
				gt(otherEnd, start)
			)
		)
		.limit(1);
	return clash;
}
