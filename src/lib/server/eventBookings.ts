import { and, eq, inArray } from 'drizzle-orm';
import { BookingError, BookingErrorKind, kindOf } from '$lib/bookingErrors';
import {
	eventBookingProblemsTable,
	eventPositionsTable,
	type Event,
	type EventBookingProblem
} from '$lib/db/schema/events';
import { usersTable } from '$lib/db/schema/users';
import type { Database } from '$lib/server/db';
import { enqueueWithLarry } from '$lib/server/discord';
import type { LarryBinding } from '$lib/server/larry';
import { bookingFailedAlert, type FailedBooking } from '$lib/server/bookingAlerts';
import { logger } from '$lib/server/logger';
import { fetchArtccInformation } from '$lib/server/vatsim/vnasDataClient';
import type { AtcBooking, BookingsClient } from '$lib/types/bookings';
import {
	EVENT_BOOKING_PREFIX,
	eventIdOf,
	formatBookingTime,
	getPositionCallsigns
} from '$lib/utils/bookings';

// Keeps event rosters on the booking calendar: a controller who holds an event position is booked
// on its callsign, as an event booking, for the event's hours. A student training on the position
// (it has a monitor, see eventTraining) is booked the same way, as a training booking. A roster
// only holds positions once it is out: an open roster when the event is published, an assigned one
// when its manager publishes the roster. A booking the booking system refuses or can't take never fails the event
// action that triggered it: it's logged, kept as a problem the events team sees on the event (see
// readBookingProblems), and posted to the tech team's bookings-alerts channel through Larry. A
// manager can resync the event (resyncEvent) to put the calendar right once the cause is fixed.

type Held = Pick<Event, 'isPublished' | 'isRosterPublished' | 'rosterType' | 'endTime'>;

// Whether the event's assigned controllers should be on the calendar
export const holdsBookings = (event: Held, now = new Date()) =>
	event.isPublished &&
	event.isRosterPublished &&
	event.rosterType !== 'none' &&
	event.endTime > now;

// Our ID for one controller on one event position: ev_<event id>_<hash>, within the booking system's 64
// characters. The event ID stays readable so /bookings can group by event; the hash covers the
// position and CID, so putting someone else on the position is a cancel and a new booking.
export async function eventBookingId(eventId: string, positionId: string, cid: string) {
	const bytes = new TextEncoder().encode(`${eventId}:${positionId}:${cid}`);
	const hash = await crypto.subtle.digest('SHA-256', bytes);
	const hex = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
	return `${EVENT_BOOKING_PREFIX}${eventId}_${hex.slice(0, 16)}`;
}

/** Where failures are reported: Larry, and the site's address for the alert's link. */
export type BookingAlerts = { larry: LarryBinding | undefined; origin: string };

type Assigned = { positionId: string; cid: string; training?: boolean };
type Action = EventBookingProblem['action'];

async function assignedPositions(db: Database, eventId: string): Promise<Assigned[]> {
	const positions = await db.query.eventPositionsTable.findMany({
		where: eq(eventPositionsTable.eventId, eventId),
		with: { user: { columns: { cid: true } } }
	});

	return positions.flatMap((position) =>
		position.user
			? [
					{
						positionId: position.position,
						cid: position.user.cid,
						training: position.monitorUserId !== null
					}
				]
			: []
	);
}

// Whether a position's holder is a student training on it
async function isTraining(db: Database, eventId: string, positionId: string) {
	const position = await db.query.eventPositionsTable.findFirst({
		where: and(
			eq(eventPositionsTable.eventId, eventId),
			eq(eventPositionsTable.position, positionId)
		),
		columns: { monitorUserId: true }
	});
	return !!position?.monitorUserId;
}

async function cidOf(db: Database, userId: string | null | undefined) {
	if (!userId) return null;
	const user = await db.query.usersTable.findFirst({
		where: (users, { eq }) => eq(users.id, userId),
		columns: { cid: true }
	});
	return user?.cid ?? null;
}

/**
 * One sync's work on one event: the position callsigns, read from vNAS at most once however many
 * positions it touches, and the failures it collected, alerted together at the end.
 */
class Run {
	readonly failures: FailedBooking[] = [];
	#callsigns: Promise<Record<string, string>> | undefined;

	constructor(
		readonly db: Database,
		readonly event: Event
	) {}

	/** Every vNAS position ID's callsign; throws a POSITION_DATA BookingError when vNAS fails. */
	callsigns() {
		this.#callsigns ??= fetchArtccInformation()
			.then(({ facility }) => getPositionCallsigns(facility))
			.catch((error) => {
				const reason = error instanceof Error ? error.message : String(error);
				throw new BookingError(BookingErrorKind.POSITION_DATA, reason);
			});
		return this.#callsigns;
	}

	async callsignOf(positionId: string) {
		const callsign = (await this.callsigns())[positionId];
		if (!callsign) {
			throw new BookingError(
				BookingErrorKind.NO_CALLSIGN,
				"vNAS lists no callsign for this position, so it can't be booked"
			);
		}
		return callsign;
	}

	/**
	 * Runs one position's booking work. Success clears any problem kept for that position and
	 * controller; failure is logged, kept as a problem and collected for the alert. Never throws.
	 */
	async attempt(
		{ positionId, cid }: Assigned,
		action: Action,
		work: () => Promise<unknown>,
		knownCallsign?: string
	) {
		const thisOne = and(
			eq(eventBookingProblemsTable.eventId, this.event.id),
			eq(eventBookingProblemsTable.positionId, positionId),
			eq(eventBookingProblemsTable.cid, cid)
		);
		try {
			await work();
			await this.db.delete(eventBookingProblemsTable).where(thisOne);
			return true;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const kind = kindOf(error);
			logger.error(
				`Could not ${action} event booking ${positionId} for ${cid} on ${this.event.id} (${kind})`,
				{ error }
			);
			const callsign =
				knownCallsign ??
				(await this.callsigns()
					.then((all) => all[positionId] ?? null)
					.catch(() => null));
			this.failures.push({ positionId, callsign, cid, action, kind, message });
			try {
				await this.db.delete(eventBookingProblemsTable).where(thisOne);
				await this.db.insert(eventBookingProblemsTable).values({
					id: crypto.randomUUID(),
					eventId: this.event.id,
					positionId,
					callsign,
					cid,
					action,
					kind,
					message,
					createdAt: new Date()
				});
			} catch (saveError) {
				logger.error(`Could not keep the booking problem for ${positionId} on ${this.event.id}`, {
					error: saveError
				});
			}
			return false;
		}
	}

	/** Posts one bookings-alerts message for everything that failed in this run. Never throws. */
	async alert(alerts: BookingAlerts | undefined) {
		if (this.failures.length === 0 || !alerts) return;
		try {
			const cids = [...new Set(this.failures.map((failure) => failure.cid))];
			const people = await this.db.query.usersTable.findMany({
				where: inArray(usersTable.cid, cids),
				columns: { cid: true, firstName: true, lastName: true, preferredName: true }
			});
			const names = Object.fromEntries(
				people.map((person) => [
					person.cid,
					person.preferredName || `${person.firstName} ${person.lastName}`
				])
			);
			await enqueueWithLarry(
				alerts.larry,
				bookingFailedAlert(
					this.event,
					this.failures,
					names,
					`${alerts.origin}/events/${this.event.id}/positions`
				)
			);
		} catch (error) {
			logger.error(`Could not alert the booking failures of ${this.event.id}`, { error });
		}
	}
}

async function book(run: Run, { positionId, cid, training }: Assigned, client: BookingsClient) {
	const callsign = await run.callsignOf(positionId);
	await client.createBooking({
		externalId: await eventBookingId(run.event.id, positionId, cid),
		cid: Number(cid),
		callsign,
		type: training ? 'training' : 'event',
		start: run.event.startTime,
		end: run.event.endTime
	});
}

const cancel = async (client: BookingsClient, eventId: string, { positionId, cid }: Assigned) =>
	client.cancelBooking({ externalId: await eventBookingId(eventId, positionId, cid) });

const reschedule = async (client: BookingsClient, event: Event, { positionId, cid }: Assigned) =>
	client.updateBooking({
		externalId: await eventBookingId(event.id, positionId, cid),
		start: event.startTime,
		end: event.endTime
	});

// Runs a sync's work, logging rather than throwing whatever escapes it, then alerts its failures
async function safely(
	what: string,
	run: Run,
	alerts: BookingAlerts | undefined,
	work: () => Promise<unknown>
) {
	try {
		await work();
	} catch (error) {
		logger.error(`Could not update event bookings (${what})`, { error });
	}
	await run.alert(alerts);
}

/**
 * A controller was put on, or taken off, one position. `previousUserId` held it before, `userId`
 * holds it now; either may be null. Does nothing unless the event's roster is out.
 */
export async function syncAssignment(
	client: BookingsClient | undefined,
	db: Database,
	event: Event,
	positionId: string,
	{ previousUserId, userId }: { previousUserId?: string | null; userId?: string | null },
	alerts?: BookingAlerts
) {
	if (!client || !holdsBookings(event) || previousUserId === userId) return;

	const run = new Run(db, event);
	await safely(`position ${positionId} of ${event.id}`, run, alerts, async () => {
		const [previous, next] = await Promise.all([cidOf(db, previousUserId), cidOf(db, userId)]);
		if (previous) {
			const held = { positionId, cid: previous };
			await run.attempt(held, 'cancel', () => cancel(client, event.id, held));
		}
		if (next) {
			const training = await isTraining(db, event.id, positionId);
			const held = { positionId, cid: next, training };
			await run.attempt(held, 'book', () => book(run, held, client));
		}
	});
}

/**
 * The event itself changed (published, roster published or hidden, or new hours). Compares the event
 * as it was with how it is now, and books everyone, cancels everyone, or moves everyone's hours.
 */
export async function syncEvent(
	client: BookingsClient | undefined,
	db: Database,
	before: Event,
	after: Event,
	alerts?: BookingAlerts
) {
	if (!client) return;

	const wasHolding = holdsBookings(before);
	const nowHolding = holdsBookings(after);
	const moved =
		before.startTime.getTime() !== after.startTime.getTime() ||
		before.endTime.getTime() !== after.endTime.getTime();
	if (!wasHolding && !nowHolding) return;
	if (wasHolding && nowHolding && !moved) return;

	const run = new Run(db, after);
	await safely(`event ${after.id}`, run, alerts, async () => {
		const assigned = await assignedPositions(db, after.id);

		// Each position on its own, so one refusal doesn't stop the rest
		for (const position of assigned) {
			if (!nowHolding) {
				await run.attempt(position, 'cancel', () => cancel(client, after.id, position));
			} else if (!wasHolding) {
				await run.attempt(position, 'book', () => book(run, position, client));
			} else {
				await run.attempt(position, 'move', () => reschedule(client, after, position));
			}
		}
	});
}

// An event is about to be deleted: take everyone off the calendar first
export async function cancelEvent(
	client: BookingsClient | undefined,
	db: Database,
	event: Event,
	alerts?: BookingAlerts
) {
	if (!client || !holdsBookings(event)) return;

	const run = new Run(db, event);
	await safely(`deleting event ${event.id}`, run, alerts, async () => {
		for (const position of await assignedPositions(db, event.id)) {
			await run.attempt(position, 'cancel', () => cancel(client, event.id, position));
		}
	});
}

/** What a resync did, for the manager who asked for it. */
export type ResyncSummary = {
	booked: number;
	moved: number;
	cancelled: number;
	failed: number;
	/** Bookings that were already right. */
	unchanged: number;
};

const sameHours = (booking: AtcBooking, event: Event) =>
	booking.start === formatBookingTime(event.startTime) &&
	booking.end === formatBookingTime(event.endTime);

/**
 * Puts the booking calendar right for one event: books every assigned controller who isn't on it,
 * moves any whose hours differ from the event's, and cancels the event's bookings nobody holds any
 * more (or every one, when the roster isn't out). The event's kept problems are cleared first, so
 * what's left afterwards is what this resync couldn't fix. Throws when the booking system's list
 * can't be read, since nothing can be compared without it; that changes nothing.
 */
export async function resyncEvent(
	client: BookingsClient,
	db: Database,
	event: Event,
	alerts?: BookingAlerts
): Promise<ResyncSummary> {
	const [listed, assigned] = await Promise.all([
		client.listOrgBookings(),
		holdsBookings(event) ? assignedPositions(db, event.id) : Promise.resolve([] as Assigned[])
	]);
	const onCalendar = listed.filter((booking) => eventIdOf(booking.externalId) === event.id);

	await clearBookingProblems(db, event.id);
	const run = new Run(db, event);
	const summary: ResyncSummary = { booked: 0, moved: 0, cancelled: 0, failed: 0, unchanged: 0 };
	const count = (done: boolean, outcome: 'booked' | 'moved' | 'cancelled') => {
		summary[done ? outcome : 'failed'] += 1;
	};

	const wanted = new Set<string>();
	for (const position of assigned) {
		const externalId = await eventBookingId(event.id, position.positionId, position.cid);
		wanted.add(externalId);
		const existing = onCalendar.find((booking) => booking.externalId === externalId);

		if (!existing) {
			count(await run.attempt(position, 'book', () => book(run, position, client)), 'booked');
		} else if (!sameHours(existing, event)) {
			count(
				await run.attempt(position, 'move', () => reschedule(client, event, position)),
				'moved'
			);
		} else {
			summary.unchanged += 1;
		}
	}

	// Bookings for positions or controllers the roster no longer has. Their position is named by its
	// callsign when vNAS can't say which position it was.
	const stale = onCalendar.filter((booking) => !wanted.has(booking.externalId ?? ''));
	if (stale.length > 0) {
		const byCallsign = await run
			.callsigns()
			.then((all) => Object.fromEntries(Object.entries(all).map(([id, cs]) => [cs, id])))
			.catch(() => ({}) as Record<string, string>);
		for (const booking of stale) {
			const held = {
				positionId: byCallsign[booking.callsign] ?? booking.callsign,
				cid: String(booking.cid)
			};
			const externalId = booking.externalId!;
			count(
				await run.attempt(
					held,
					'cancel',
					() => client.cancelBooking({ externalId }),
					booking.callsign
				),
				'cancelled'
			);
		}
	}

	await run.alert(alerts);
	logger.info(`Resynced the bookings of event ${event.id}`, summary);
	return summary;
}

/** The booking problems kept for an event, oldest first, for its managers to see. */
export const readBookingProblems = (db: Database, eventId: string) =>
	db.query.eventBookingProblemsTable.findMany({
		where: eq(eventBookingProblemsTable.eventId, eventId),
		orderBy: (problems, { asc }) => [asc(problems.createdAt)]
	});

/** Clears an event's booking problems: a manager dismissed them, or the event is gone. */
export const clearBookingProblems = (db: Database, eventId: string) =>
	db.delete(eventBookingProblemsTable).where(eq(eventBookingProblemsTable.eventId, eventId));
