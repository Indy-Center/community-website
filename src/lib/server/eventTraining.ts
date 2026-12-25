import { and, eq, gt, lt, ne, notExists, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { eventPositionsTable, eventsTable, type Event } from '$lib/db/schema/events';
import { vatsimControllersTable } from '$lib/db/schema/vatsimControllers';
import type { Database } from '$lib/server/db';
import { memberName } from '$lib/members';
import type { CmsPosition } from '$lib/types/bookings';
import { isMentor } from '$lib/utils/bookings';
import { certifiedPositionIds, type Held } from '$lib/utils/eventSignUp';

// Training on an event roster: a mentor or instructor on the events team can put a student on a
// position they aren't certified for, with a mentor or instructor monitoring them. A monitor has
// one student at a time, across every event whose hours overlap. The position is then booked as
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

type Hours = Pick<Event, 'startTime' | 'endTime'>;

const other = alias(eventPositionsTable, 'other_position');

// Positions of events with a roster whose hours overlap these. Back-to-back events don't.
const during = ({ startTime, endTime }: Hours) =>
	and(
		ne(eventsTable.rosterType, 'none'),
		lt(eventsTable.startTime, endTime),
		gt(eventsTable.endTime, startTime)
	);

/**
 * True, in a position's update, when `monitorUserId` has no student on any other position during
 * the event. Part of the update itself, so two managers at once can't give a monitor two students.
 */
export const monitorIsFree = (
	db: Database,
	event: Event,
	positionId: string,
	monitorUserId: string
) =>
	notExists(
		db
			.select({ position: other.position })
			.from(other)
			.innerJoin(eventsTable, eq(eventsTable.id, other.eventId))
			.where(
				and(
					eq(other.monitorUserId, monitorUserId),
					or(ne(other.eventId, event.id), ne(other.position, positionId)),
					during(event)
				)
			)
	);

/**
 * The first other event that one of this event's monitors would have a student at too, were this
 * event held at `hours`. Undefined when there is none.
 */
export async function findMonitorClash(db: Database, eventId: string, hours: Hours) {
	const [clash] = await db
		.select({ monitorUserId: other.monitorUserId, eventName: eventsTable.name })
		.from(eventPositionsTable)
		.innerJoin(
			other,
			and(eq(other.monitorUserId, eventPositionsTable.monitorUserId), ne(other.eventId, eventId))
		)
		.innerJoin(eventsTable, eq(eventsTable.id, other.eventId))
		.where(and(eq(eventPositionsTable.eventId, eventId), during(hours)))
		.limit(1);
	return clash;
}
