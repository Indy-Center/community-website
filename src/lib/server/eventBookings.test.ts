import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { eventPositionsTable, eventsTable, type Event } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { stubBookingsClient } from '$lib/testing/bookings';
import { seedMember, testDb } from '$lib/testing/db';
import type { BookingsClient } from '$lib/types/bookings';
import { eventIdOf } from '$lib/utils/bookings';
import { BookingRefusedError } from '$lib/server/bookingsApi';
import { BookingError, BookingErrorKind } from '$lib/bookingErrors';
import { LarryChannel } from '$lib/server/larry';
import { fakeLarry } from '$lib/testing/larry';
import { formatBookingTime } from '$lib/utils/bookings';
import type { AtcBooking } from '$lib/types/bookings';
import {
	cancelEvent,
	clearBookingProblems,
	eventBookingId,
	holdsBookings,
	readBookingProblems,
	resyncEvent,
	syncAssignment,
	syncEvent
} from './eventBookings';

const vnas = vi.hoisted(() => ({ down: false, calls: 0 }));

vi.mock('$lib/server/vatsim/vnasDataClient', () => ({
	fetchArtccInformation: async () => {
		vnas.calls += 1;
		if (vnas.down) throw new Error('vNAS ARTCC data for ZID failed: HTTP 504');
		return {
			facility: {
				id: 'ZID',
				positions: [],
				childFacilities: [
					{
						id: 'IND',
						childFacilities: [],
						positions: [
							{ id: 'pos-twr', callsign: 'IND_TWR' },
							{ id: 'pos-gnd', callsign: 'IND_GND' },
							{ id: 'pos-tmu', callsign: 'ZID_TMU' }
						]
					}
				]
			}
		};
	}
}));

const HOUR = 3600000;
const EVENT_ID = 'event-1';

// A position held for the whole event, with no shifts
const whole = (position: string) => ({
	position,
	shiftId: null,
	shiftStart: null,
	shiftEnd: null
});

const stubClient = () => stubBookingsClient() satisfies BookingsClient;

let db: Database;

beforeEach(async () => {
	vnas.down = false;
	vnas.calls = 0;
	db = await testDb();
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Jane',
		lastName: 'Doe',
		user: { id: 'user-jane', email: 'jane@private.example.test' }
	});
	await seedMember(db, {
		cid: '1000002',
		firstName: 'Alex',
		lastName: 'Sample',
		user: { id: 'user-alex', email: 'alex@private.example.test' }
	});
});

async function makeEvent(
	overrides: Partial<Event> = {},
	positions: Record<string, string | null> = {}
) {
	const values = {
		id: EVENT_ID,
		name: 'Example Fly-In',
		type: 'home',
		rosterType: 'open' as const,
		description: 'A made-up event.',
		startTime: new Date(Date.now() + 48 * HOUR),
		endTime: new Date(Date.now() + 51 * HOUR),
		isPublished: true,
		isRosterPublished: true,
		...overrides
	};
	await db.insert(eventsTable).values(values);
	for (const [position, userId] of Object.entries(positions)) {
		await db.insert(eventPositionsTable).values({ eventId: EVENT_ID, position, userId });
	}
	return (await db.query.eventsTable.findFirst({ where: eq(eventsTable.id, EVENT_ID) }))!;
}

const reload = async () =>
	(await db.query.eventsTable.findFirst({ where: eq(eventsTable.id, EVENT_ID) }))!;

describe('eventBookingId', () => {
	it('fits the booking system’s 64 characters, names its event, and differs by controller', async () => {
		const eventId = crypto.randomUUID();
		const id = await eventBookingId(eventId, '01GFTXMTZDDJ9XKMJ7AX0EXKQF', '1000001');

		expect(id.length).toBeLessThanOrEqual(64);
		expect(id).toMatch(/^ev_.+_[0-9a-f]{16}$/);
		expect(eventIdOf(id)).toBe(eventId);
		expect(await eventBookingId('e', 'p', '1000001')).not.toBe(
			await eventBookingId('e', 'p', '1000002')
		);
		expect(await eventBookingId('e', 'p', '1000001')).toBe(
			await eventBookingId('e', 'p', '1000001')
		);
	});
});

describe('holdsBookings', () => {
	const event = (overrides: Partial<Event>) =>
		({
			isPublished: true,
			isRosterPublished: true,
			rosterType: 'open',
			endTime: new Date(Date.now() + HOUR),
			...overrides
		}) as Event;

	it('needs a published event with a published roster that has not ended', () => {
		expect(holdsBookings(event({}))).toBe(true);
		expect(holdsBookings(event({ isPublished: false }))).toBe(false);
		expect(holdsBookings(event({ isRosterPublished: false }))).toBe(false);
		expect(holdsBookings(event({ rosterType: 'none' }))).toBe(false);
		expect(holdsBookings(event({ endTime: new Date(Date.now() - HOUR) }))).toBe(false);
	});
});

describe('syncAssignment', () => {
	it('books someone who signs up for a position, as an event on its callsign', async () => {
		const client = stubClient();
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });

		await syncAssignment(client, db, event, whole('pos-twr'), {
			previousUserId: null,
			userId: 'user-jane'
		});

		expect(client.createBooking).toHaveBeenCalledOnce();
		expect(client.createBooking).toHaveBeenCalledWith({
			externalId: await eventBookingId(EVENT_ID, 'pos-twr', '1000001'),
			cid: 1000001,
			callsign: 'IND_TWR',
			type: 'event',
			start: event.startTime,
			end: event.endTime
		});
	});

	it('books a TMU position held on an event roster, though TMU is not bookable on its own', async () => {
		const client = stubClient();
		const event = await makeEvent({}, { 'pos-tmu': 'user-jane' });

		await syncAssignment(client, db, event, whole('pos-tmu'), { userId: 'user-jane' });

		expect(client.createBooking).toHaveBeenCalledWith(
			expect.objectContaining({ cid: 1000001, callsign: 'ZID_TMU', type: 'event' })
		);
	});

	it('cancels the old booking and books the new person when a position changes hands', async () => {
		const client = stubClient();
		const event = await makeEvent({}, { 'pos-twr': 'user-alex' });

		await syncAssignment(client, db, event, whole('pos-twr'), {
			previousUserId: 'user-jane',
			userId: 'user-alex'
		});

		expect(client.cancelBooking).toHaveBeenCalledWith({
			externalId: await eventBookingId(EVENT_ID, 'pos-twr', '1000001')
		});
		expect(client.createBooking).toHaveBeenCalledWith(
			expect.objectContaining({ cid: 1000002, callsign: 'IND_TWR' })
		);
	});

	it('cancels the booking when someone gives a position up', async () => {
		const client = stubClient();
		const event = await makeEvent({}, { 'pos-twr': null });

		await syncAssignment(client, db, event, whole('pos-twr'), {
			previousUserId: 'user-jane',
			userId: null
		});

		expect(client.cancelBooking).toHaveBeenCalledOnce();
		expect(client.createBooking).not.toHaveBeenCalled();
	});

	it('does nothing while the roster is not out, or when no one changed', async () => {
		const client = stubClient();
		const draft = await makeEvent({ rosterType: 'assigned', isRosterPublished: false });

		await syncAssignment(client, db, draft, whole('pos-twr'), { userId: 'user-jane' });
		await syncAssignment(client, db, { ...draft, isRosterPublished: true }, whole('pos-twr'), {
			previousUserId: 'user-jane',
			userId: 'user-jane'
		});

		expect(client.createBooking).not.toHaveBeenCalled();
		expect(client.cancelBooking).not.toHaveBeenCalled();
	});

	it('skips a position vNAS has no callsign for, without failing, and keeps that as a problem', async () => {
		const client = stubClient();
		const event = await makeEvent({}, { 'pos-gone': 'user-jane' });

		await syncAssignment(client, db, event, whole('pos-gone'), { userId: 'user-jane' });

		expect(client.createBooking).not.toHaveBeenCalled();
		expect(await readBookingProblems(db, EVENT_ID)).toMatchObject([
			{ positionId: 'pos-gone', callsign: null, cid: '1000001', action: 'book' }
		]);
	});

	it('does not fail the caller when the booking system does, and works without one', async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValue(new Error('booking system down'));
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });

		await expect(
			syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' })
		).resolves.toBeUndefined();
		await expect(
			syncAssignment(undefined, db, event, whole('pos-twr'), { userId: 'user-jane' })
		).resolves.toBeUndefined();
	});
});

describe('booking problems', () => {
	it("keeps the booking system's reason, with the position and controller", async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValue(
			new BookingRefusedError('The controller already has a booking at this time')
		);
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });

		await syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' });

		expect(await readBookingProblems(db, EVENT_ID)).toMatchObject([
			{
				positionId: 'pos-twr',
				callsign: 'IND_TWR',
				cid: '1000001',
				action: 'book',
				message: 'The controller already has a booking at this time'
			}
		]);
	});

	it('clears a problem once that position books, and keeps one per position and controller', async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValueOnce(new Error('booking system down'));
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });

		await syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' });
		await syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' });

		expect(await readBookingProblems(db, EVENT_ID)).toEqual([]);
	});

	it("doesn't let the next controller's booking hide a failed cancel of the last one", async () => {
		const client = stubClient();
		client.cancelBooking.mockRejectedValue(new Error('booking system down'));
		const event = await makeEvent({}, { 'pos-twr': 'user-alex' });

		await syncAssignment(client, db, event, whole('pos-twr'), {
			previousUserId: 'user-jane',
			userId: 'user-alex'
		});

		expect(client.createBooking).toHaveBeenCalled();
		expect(await readBookingProblems(db, EVENT_ID)).toMatchObject([
			{ cid: '1000001', action: 'cancel' }
		]);
	});

	it('books the rest of the roster when one position is refused', async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValueOnce(new BookingRefusedError('Position is not bookable'));
		const before = await makeEvent(
			{ rosterType: 'assigned', isRosterPublished: false },
			{ 'pos-twr': 'user-jane', 'pos-gnd': 'user-alex' }
		);

		await syncEvent(client, db, before, { ...before, isRosterPublished: true });

		expect(client.createBooking).toHaveBeenCalledTimes(2);
		expect(await readBookingProblems(db, EVENT_ID)).toHaveLength(1);
	});

	it('are cleared when a manager dismisses them', async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValue(new Error('booking system down'));
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });
		await syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' });

		await clearBookingProblems(db, EVENT_ID);

		expect(await readBookingProblems(db, EVENT_ID)).toEqual([]);
	});
});

describe('syncEvent', () => {
	it('books the whole assigned roster when its manager publishes it', async () => {
		const client = stubClient();
		const before = await makeEvent(
			{ rosterType: 'assigned', isRosterPublished: false },
			{ 'pos-twr': 'user-jane', 'pos-gnd': 'user-alex' }
		);
		await db
			.update(eventsTable)
			.set({ isRosterPublished: true })
			.where(eq(eventsTable.id, EVENT_ID));

		await syncEvent(client, db, before, await reload());

		expect(client.createBooking).toHaveBeenCalledTimes(2);
		expect(
			(
				client.createBooking.mock.calls as unknown as [
					{ cid: number; callsign: string; type: string }
				][]
			)
				.map(([b]) => [b.cid, b.callsign, b.type])
				.sort()
		).toEqual([
			[1000001, 'IND_TWR', 'event'],
			[1000002, 'IND_GND', 'event']
		]);
	});

	it('takes the roster off the calendar when it is hidden or the event unpublished', async () => {
		const client = stubClient();
		const before = await makeEvent({}, { 'pos-twr': 'user-jane', 'pos-gnd': null });
		await db.update(eventsTable).set({ isPublished: false }).where(eq(eventsTable.id, EVENT_ID));

		await syncEvent(client, db, before, await reload());

		expect(client.cancelBooking).toHaveBeenCalledTimes(1);
		expect(client.createBooking).not.toHaveBeenCalled();
	});

	it('moves everyone’s hours when the event is rescheduled, and not otherwise', async () => {
		const client = stubClient();
		const before = await makeEvent({}, { 'pos-twr': 'user-jane' });

		await syncEvent(client, db, before, before);
		expect(client.updateBooking).not.toHaveBeenCalled();

		const start = new Date(before.startTime.getTime() + HOUR);
		await db.update(eventsTable).set({ startTime: start }).where(eq(eventsTable.id, EVENT_ID));
		await syncEvent(client, db, before, await reload());

		expect(client.updateBooking).toHaveBeenCalledWith({
			externalId: await eventBookingId(EVENT_ID, 'pos-twr', '1000001'),
			start: new Date(Math.floor(start.getTime() / 1000) * 1000),
			end: new Date(Math.floor(before.endTime.getTime() / 1000) * 1000)
		});
	});

	it('leaves drafts alone', async () => {
		const client = stubClient();
		const draft = await makeEvent({ isPublished: false }, { 'pos-twr': 'user-jane' });

		await syncEvent(client, db, draft, { ...draft, name: 'Renamed' });

		expect(client.createBooking).not.toHaveBeenCalled();
		expect(client.cancelBooking).not.toHaveBeenCalled();
	});
});

describe('cancelEvent', () => {
	it('cancels every assigned controller before the event is deleted', async () => {
		const client = stubClient();
		const event = await makeEvent({}, { 'pos-twr': 'user-jane', 'pos-gnd': 'user-alex' });

		await cancelEvent(client, db, event);

		expect(client.cancelBooking).toHaveBeenCalledTimes(2);
	});
});

describe('failure kinds and alerts', () => {
	const alertsWith = (larry = fakeLarry()) => ({
		larry,
		alerts: { larry: larry as never, origin: 'https://site.example.test' }
	});

	it('keeps the kind of a booking system refusal, and alerts bookings-alerts once', async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValue(
			new BookingError(
				BookingErrorKind.OVERLAP,
				'Booking overlaps with existing booking for this callsign',
				400
			)
		);
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });
		const { larry, alerts } = alertsWith();

		await syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' }, alerts);

		expect(await readBookingProblems(db, EVENT_ID)).toMatchObject([
			{ callsign: 'IND_TWR', kind: BookingErrorKind.OVERLAP }
		]);
		expect(larry.queued).toHaveLength(1);
		const [message] = larry.queued;
		expect(message.channel).toBe(LarryChannel.BOOKINGS_ALERTS);
		expect(message.embeds?.[0].title).toBe('❌ Event booking failed: IND_TWR');
		const field = message.embeds?.[0].fields?.[0];
		expect(field?.name).toBe('IND_TWR · NOT booked');
		expect(field?.value).toContain('Jane Doe (1000001)');
		expect(field?.value).toContain('Overlaps another booking (400)');
		expect(message.buttons?.[0].url).toBe(`https://site.example.test/events/${EVENT_ID}/positions`);
		expect(message.allowedMentions).toEqual({ parse: [] });
	});

	it('names a vNAS outage as position data, and reads vNAS once for a whole roster', async () => {
		vnas.down = true;
		const client = stubClient();
		const before = await makeEvent(
			{ rosterType: 'assigned', isRosterPublished: false },
			{ 'pos-twr': 'user-jane', 'pos-gnd': 'user-alex' }
		);
		const { larry, alerts } = alertsWith();

		await syncEvent(client, db, before, { ...before, isRosterPublished: true }, alerts);

		expect(client.createBooking).not.toHaveBeenCalled();
		expect(vnas.calls).toBe(1);
		const problems = await readBookingProblems(db, EVENT_ID);
		expect(problems.map((p) => p.kind)).toEqual([
			BookingErrorKind.POSITION_DATA,
			BookingErrorKind.POSITION_DATA
		]);
		expect(larry.queued).toHaveLength(1);
		expect(larry.queued[0].embeds?.[0].title).toBe('❌ 2 event bookings failed');
	});

	it('names a position vNAS has no callsign for', async () => {
		const event = await makeEvent({}, { 'pos-gone': 'user-jane' });

		await syncAssignment(stubClient(), db, event, whole('pos-gone'), { userId: 'user-jane' });

		expect(await readBookingProblems(db, EVENT_ID)).toMatchObject([
			{ kind: BookingErrorKind.NO_CALLSIGN }
		]);
	});

	it('sends no alert when everything books', async () => {
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });
		const { larry, alerts } = alertsWith();

		await syncAssignment(
			stubClient(),
			db,
			event,
			whole('pos-twr'),
			{ userId: 'user-jane' },
			alerts
		);

		expect(larry.queued).toEqual([]);
	});

	it("doesn't fail the roster change when Larry won't take the alert", async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValue(new Error('booking system down'));
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });
		const { alerts } = alertsWith(fakeLarry({ postError: new Error('unknown channel') }));

		await expect(
			syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' }, alerts)
		).resolves.toBeUndefined();
	});
});

describe('resyncEvent', () => {
	const onCalendar = async (
		event: Event,
		positionId: string,
		cid: string,
		overrides: Partial<AtcBooking> = {}
	): Promise<AtcBooking> => ({
		id: Math.floor(Math.random() * 1e6),
		externalId: await eventBookingId(event.id, positionId, cid),
		cid: Number(cid),
		callsign: positionId === 'pos-twr' ? 'IND_TWR' : 'IND_GND',
		type: 'event',
		start: formatBookingTime(event.startTime),
		end: formatBookingTime(event.endTime),
		...overrides
	});

	it('books only the controllers missing from the calendar', async () => {
		const event = await makeEvent({}, { 'pos-twr': 'user-jane', 'pos-gnd': 'user-alex' });
		const client = stubBookingsClient({ listed: [await onCalendar(event, 'pos-twr', '1000001')] });

		const done = await resyncEvent(client, db, event);

		expect(client.createBooking).toHaveBeenCalledOnce();
		expect(client.createBooking).toHaveBeenCalledWith(
			expect.objectContaining({ cid: 1000002, callsign: 'IND_GND' })
		);
		expect(done).toEqual({
			booked: 1,
			moved: 0,
			cancelled: 0,
			failed: 0,
			unchanged: 1,
			rateLimited: false
		});
	});

	it("moves bookings whose hours aren't the event's, and cancels ones nobody holds", async () => {
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });
		const stale = await onCalendar(event, 'pos-gnd', '1000002');
		const client = stubBookingsClient({
			listed: [
				await onCalendar(event, 'pos-twr', '1000001', { end: '2000-01-01 00:00:00' }),
				stale,
				// Someone else's booking, on another event or none, is left alone
				{ ...stale, id: 9, externalId: 'personal-booking' }
			]
		});

		const done = await resyncEvent(client, db, event);

		expect(client.updateBooking).toHaveBeenCalledOnce();
		expect(client.cancelBooking).toHaveBeenCalledWith({ externalId: stale.externalId });
		expect(client.cancelBooking).toHaveBeenCalledOnce();
		expect(done).toMatchObject({ moved: 1, cancelled: 1, booked: 0 });
	});

	it("cancels the event's bookings when its roster isn't out", async () => {
		const event = await makeEvent(
			{ isRosterPublished: false, rosterType: 'assigned' },
			{ 'pos-twr': 'user-jane' }
		);
		const client = stubBookingsClient({ listed: [await onCalendar(event, 'pos-twr', '1000001')] });

		const done = await resyncEvent(client, db, event);

		expect(client.createBooking).not.toHaveBeenCalled();
		expect(done).toMatchObject({ cancelled: 1 });
	});

	it('replaces old problems with what still fails, and alerts it', async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValueOnce(new Error('booking system down'));
		const event = await makeEvent({}, { 'pos-twr': 'user-jane', 'pos-gnd': 'user-alex' });
		await syncAssignment(client, db, event, whole('pos-twr'), { userId: 'user-jane' });
		expect(await readBookingProblems(db, EVENT_ID)).toHaveLength(1);

		client.createBooking.mockReset();
		// The stub's mock takes no arguments; this one reads the booking it is given
		client.createBooking.mockImplementation((async (booking: { callsign: string }) => {
			if (booking.callsign === 'IND_GND') {
				throw new BookingError(BookingErrorKind.UNAUTHORIZED, 'Invalid or missing API key', 401);
			}
		}) as never);
		const larry = fakeLarry();

		const done = await resyncEvent(client, db, event, { larry: larry as never, origin: 'x' });

		expect(done).toMatchObject({ booked: 1, failed: 1 });
		expect(await readBookingProblems(db, EVENT_ID)).toMatchObject([
			{ callsign: 'IND_GND', kind: BookingErrorKind.UNAUTHORIZED }
		]);
		expect(larry.queued).toHaveLength(1);
	});

	it('stops asking once the booking system says to slow down, and keeps the rest as problems', async () => {
		const client = stubClient();
		client.createBooking.mockRejectedValue(
			new BookingError(BookingErrorKind.RATE_LIMITED, 'Too many requests', 429)
		);
		const event = await makeEvent({}, { 'pos-twr': 'user-jane', 'pos-gnd': 'user-alex' });

		const done = await resyncEvent(client, db, event);

		expect(client.createBooking).toHaveBeenCalledOnce();
		expect(done).toMatchObject({ booked: 0, failed: 2, rateLimited: true });
		expect(await readBookingProblems(db, EVENT_ID)).toHaveLength(2);
	});

	it("throws, changing nothing, when the calendar can't be read", async () => {
		const client = stubClient();
		client.listOrgBookings.mockRejectedValue(new Error('booking system down'));
		const event = await makeEvent({}, { 'pos-twr': 'user-jane' });

		await expect(resyncEvent(client, db, event)).rejects.toThrow('booking system down');
		expect(client.createBooking).not.toHaveBeenCalled();
	});
});
