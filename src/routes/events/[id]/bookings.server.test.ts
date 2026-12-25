import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { stubBookingsClient } from '$lib/testing/bookings';
import { expectNothingPrivate, seedMember, testDb } from '$lib/testing/db';
import { callLoad } from '$lib/testing/site';
import type { AtcBooking, BookingsClient } from '$lib/types/bookings';
import { formatBookingTime } from '$lib/utils/bookings';
import { load } from './+page.server';

const HOUR = 3600000;
const START = Date.now() + 48 * HOUR;
/** The event runs from hour 0 to hour 4. */
const at = (hour: number) => new Date(START + hour * HOUR);

const booking = (id: number, callsign: string, from: number, to: number, cid = 1000001) =>
	({
		id,
		externalId: `ext-${id}`,
		callsign,
		cid,
		type: 'booking',
		start: formatBookingTime(at(from)),
		end: formatBookingTime(at(to))
	}) satisfies AtcBooking;

let db: Database;

beforeEach(async () => {
	db = await testDb();
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Robin',
		lastName: 'Hiddenlast',
		namePrivacy: true
	});
	await seedEvent({});
});

async function seedEvent(change: Partial<typeof eventsTable.$inferInsert>) {
	await db.delete(eventsTable);
	await db.insert(eventsTable).values({
		id: 'event-1',
		name: 'Example Fly-In',
		type: 'home',
		rosterType: 'none',
		bookingLink: true,
		description: 'A made-up event.',
		startTime: at(0),
		endTime: at(4),
		isPublished: true,
		...change
	});
}

const visit = (bookings: BookingsClient | undefined, signedIn = true) =>
	callLoad(load, {
		locals: {
			db,
			roles: [],
			bookings,
			positions: async () => [],
			...(signedIn ? { user: { id: 'user-1', cid: '1000009', membership: 'controller' } } : {})
		},
		params: { id: 'event-1' },
		url: new URL('https://flyindycenter.com/events/event-1')
	}) as Promise<Exclude<Awaited<ReturnType<typeof load>>, void>>;

describe('bookings on the page of an event with no roster', () => {
	it('lists what overlaps the event, Center first, and nothing that only touches it', async () => {
		const listed = [
			booking(1, 'IND_GND', 0, 4),
			booking(2, 'IND_83_CTR', 3, 6),
			booking(3, 'IND_APP', -2, 1),
			booking(4, 'IND_TWR', -3, 0),
			booking(5, 'SDF_TWR', 4, 6)
		];
		const { bookedPositions } = await visit(stubBookingsClient({ listed }));

		expect(bookedPositions?.map(({ callsign }) => callsign)).toEqual([
			'IND_83_CTR',
			'IND_APP',
			'IND_GND'
		]);
	});

	it('names who booked to signed-in members, honouring name privacy', async () => {
		const listed = [booking(1, 'IND_APP', 0, 4), booking(2, 'IND_GND', 0, 4, 1000005)];
		const data = await visit(stubBookingsClient({ listed }));

		expect(data.bookedPositions?.map(({ controller }) => controller)).toEqual([
			{ cid: 1000001, name: 'Robin 1000001' },
			{ cid: 1000005, name: null }
		]);
		expectNothingPrivate(data, ['Hiddenlast']);
	});

	it('gives signed-out visitors positions and times, but nobody by name or CID', async () => {
		const data = await visit(stubBookingsClient({ listed: [booking(1, 'IND_APP', 0, 4)] }), false);

		expect(data.bookedPositions).toHaveLength(1);
		expect(JSON.stringify(data)).not.toMatch(/Robin|1000001/);
	});

	it("still shows the event when the booking system can't be read", async () => {
		const down = stubBookingsClient();
		down.listOrgBookings = vi.fn(async () => {
			throw new Error('booking system down');
		});

		for (const client of [down, undefined]) {
			expect(await visit(client)).toMatchObject({ takesBookings: true, bookedPositions: null });
		}
	});

	it.each([
		['without the booking option', { bookingLink: false }],
		['with a roster', { rosterType: 'assigned' as const }],
		['once it has ended', { startTime: at(-60), endTime: at(-50) }]
	])('asks for none %s', async (_, change) => {
		await seedEvent(change);
		const client = stubBookingsClient();

		expect(await visit(client)).toMatchObject({ takesBookings: false, bookedPositions: null });
		expect(client.listOrgBookings).not.toHaveBeenCalled();
	});
});
