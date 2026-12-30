import { and, asc, eq, gt } from 'drizzle-orm';
import { eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { logger } from '$lib/server/logger';
import type { BookingsClient } from '$lib/types/bookings';
import { airportCode } from '$lib/utils/airports';
import { getPositionType, notEnded, parseBookingTime, sortBookings } from '$lib/utils/bookings';

/**
 * What the library's airport pages show from this site, served by `CommunityRpc` (README, RPC for
 * other Workers). The library keeps its own copy of these types.
 */

/** An event at an airport. Its page is `https://flyindycenter.com/events/<id>`. */
export type AirportEvent = { id: string; name: string; start: Date; end: Date };
export type AirportBooking = { callsign: string; start: Date; end: Date };

/** The published events at an airport that haven't ended, soonest first. */
export async function readAirportEvents(
	db: Database,
	airport: string,
	now = new Date()
): Promise<AirportEvent[]> {
	const code = airportCode(airport);
	const events = await db
		.select({
			id: eventsTable.id,
			name: eventsTable.name,
			start: eventsTable.startTime,
			end: eventsTable.endTime,
			airports: eventsTable.airports
		})
		.from(eventsTable)
		.where(and(eq(eventsTable.isPublished, true), gt(eventsTable.endTime, now)))
		.orderBy(asc(eventsTable.startTime));
	return events
		.filter(({ airports }) => airports.includes(code))
		.map(({ id, name, start, end }) => ({ id, name, start, end }));
}

/**
 * The bookings of an airport's own positions, ramp to approach, that haven't ended, soonest first.
 * Told by callsign, not facility: Dayton's approach (DAY_M_APP) belongs to Columbus, and Center
 * positions (IND_17_CTR) start with IND. Who booked is left out. Null when the booking system isn't
 * set up or can't be read.
 */
export async function readAirportBookings(
	client: BookingsClient | undefined,
	airport: string,
	now = new Date()
): Promise<AirportBooking[] | null> {
	if (!client) return null;
	const prefix = `${airportCode(airport)}_`;
	try {
		const bookings = await client.listOrgBookings();
		return sortBookings(notEnded(bookings, now))
			.filter(
				({ callsign }) =>
					callsign.startsWith(prefix) &&
					['TRACON', 'ATCT'].includes(getPositionType(callsign) ?? '')
			)
			.map(({ callsign, start, end }) => ({
				callsign,
				start: parseBookingTime(start),
				end: parseBookingTime(end)
			}));
	} catch (error) {
		logger.error(`Failed to read the bookings at ${airport}`, error);
		return null;
	}
}
