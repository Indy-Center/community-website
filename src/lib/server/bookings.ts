import { inArray } from 'drizzle-orm';
import { eventsTable } from '$lib/db/schema/events';
import { vatsimControllersTable } from '$lib/db/schema/vatsimControllers';
import { memberName } from '$lib/members';
import type { Database } from '$lib/server/db';
import { logger } from '$lib/server/logger';
import type { AtcBooking, BookingsClient } from '$lib/types/bookings';
import { bookingsDuring, eventIdOf } from '$lib/utils/bookings';
import { inGroups } from '$lib/utils/inGroups';

// Who made these bookings, by CID. The same rule as the roster: a preferred name they chose, else
// first and last name, with a privacy-flagged member's last name replaced by their CID. Anyone off
// the roster is left out, and shows by CID.
export async function fetchBookingNames(db: Database, bookings: AtcBooking[]) {
	const cids = [...new Set(bookings.map((booking) => String(booking.cid)))];
	if (cids.length === 0) return {} as Record<string, string>;

	const groups = await Promise.all(
		inGroups(cids, 90).map((some) =>
			db.query.vatsimControllersTable.findMany({
				where: inArray(vatsimControllersTable.cid, some),
				columns: { cid: true, firstName: true, lastName: true, namePrivacy: true },
				with: { user: { columns: { preferredName: true } } }
			})
		)
	);
	return Object.fromEntries(
		groups
			.flat()
			.map((member) => [
				member.cid,
				memberName({ ...member, preferredName: member.user?.preferredName })
			])
	);
}

/**
 * What's booked during an event, for its page: every booking that overlaps its hours, however it
 * was made. Position and time only, unless `withNames`: names are for signed-in members, as on
 * /bookings. Null when the booking system isn't set up or can't be read.
 */
export async function fetchBookingsDuring(
	client: BookingsClient | undefined,
	db: Database,
	{ startTime, endTime }: { startTime: Date; endTime: Date },
	withNames: boolean
) {
	if (!client) return null;
	try {
		const bookings = bookingsDuring(await client.listOrgBookings(), startTime, endTime);
		const names = withNames ? await fetchBookingNames(db, bookings) : {};
		return bookings.map(({ id, callsign, type, start, end, cid }) => ({
			id,
			callsign,
			type,
			start,
			end,
			...(withNames ? { controller: { cid, name: names[cid] ?? null } } : {})
		}));
	} catch (error) {
		logger.error('Failed to read the bookings during an event', { error });
		return null;
	}
}

// The names of the events these bookings were made for, by event ID. Only their names go to the
// page; an event we no longer have is left out.
export async function fetchEventNames(db: Database, bookings: AtcBooking[]) {
	const ids = [...new Set(bookings.flatMap((booking) => eventIdOf(booking.externalId) ?? []))];
	if (ids.length === 0) return {} as Record<string, string>;

	const events = await db
		.select({ id: eventsTable.id, name: eventsTable.name })
		.from(eventsTable)
		.where(inArray(eventsTable.id, ids));

	return Object.fromEntries(events.map((event) => [event.id, event.name]));
}
