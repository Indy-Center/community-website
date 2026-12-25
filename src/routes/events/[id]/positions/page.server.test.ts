import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '$lib/server/db';
import { eq } from 'drizzle-orm';
import { credentialName } from '$lib/credentials';
import { eventPositionsTable } from '$lib/db/schema/events';
import {
	AVAILABLE_CREDENTIALS,
	expectNothingPrivate,
	seedAvailableCredentials,
	seedEvent,
	seedMember,
	testDb
} from '$lib/testing/db';
import { callLoad } from '$lib/testing/site';
import { Role } from '$lib/utils/permissions';
import { actions, load } from './+page.server';
import { eventsTable } from '$lib/db/schema/events';
import { BookingErrorKind } from '$lib/bookingErrors';
import { cmsPosition, stubBookingsClient } from '$lib/testing/bookings';
import { fakeLarry } from '$lib/testing/larry';

vi.mock('$lib/server/vatsim/vnasDataClient.js', () => ({
	fetchArtccInformation: async () => null
}));

const EVENT_ID = 'event-1';

let db: Database;

beforeEach(async () => {
	db = await testDb();
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Jane',
		lastName: 'Doe',
		user: { id: 'user-jane', email: 'jane@private.example.test', operatingInitials: 'JD' }
	});
	await seedMember(db, {
		cid: '1000002',
		firstName: 'Alex',
		lastName: 'Sample',
		user: { id: 'user-alex', email: 'alex@private.example.test', preferredName: 'Al Sample' }
	});
	await seedEvent(db, {
		id: EVENT_ID,
		positions: [{ position: 'IND_APP', userId: 'user-jane' }],
		requests: [{ id: 'request-1', userId: 'user-alex', comments: 'Any tower.' }]
	});
});

function visitAsEventManager() {
	return callLoad(load, {
		locals: { db, roles: [Role.CAN_MANAGE_EVENTS] },
		params: { id: EVENT_ID },
		depends: () => {}
	}) as Promise<Exclude<Awaited<ReturnType<typeof load>>, void>>;
}

describe('/events/[id]/positions', () => {
	it('offers every member to assign, by name, with what the picker searches on', async () => {
		const { users } = await visitAsEventManager();

		expect(users).toEqual([
			{
				id: 'user-alex',
				cid: '1000002',
				firstName: 'Alex',
				lastName: 'Sample',
				preferredName: 'Al Sample',
				operatingInitials: null
			},
			{
				id: 'user-jane',
				cid: '1000001',
				firstName: 'Jane',
				lastName: 'Doe',
				preferredName: null,
				operatingInitials: 'JD'
			}
		]);
	});

	it('serves the available credentials, so required credentials show by name', async () => {
		await seedAvailableCredentials(db);
		await db
			.update(eventPositionsTable)
			.set({ requiredCertifications: ['T-RC'], requiredEndorsements: ['T2-CTR', 'GONE-1'] })
			.where(eq(eventPositionsTable.position, 'IND_APP'));

		const { event, credentials } = await visitAsEventManager();

		expect(credentials).toEqual(AVAILABLE_CREDENTIALS);
		const [position] = event.positions;
		expect(
			position.requiredCertifications.map((code) => credentialName(credentials, code))
		).toEqual(['Terminal Radar Control']);
		// A code that isn't among the available credentials shows as itself
		expect(position.requiredEndorsements.map((code) => credentialName(credentials, code))).toEqual([
			'Tier 2 Center',
			'GONE-1'
		]);
	});

	it("sends an event manager no member's email or Connect record", async () => {
		expectNothingPrivate(await visitAsEventManager());
	});
});

describe('/events/[id]/positions actions', () => {
	const asManager = (extra: object = {}) =>
		({
			params: { id: EVENT_ID },
			url: new URL(`https://site.example.test/events/${EVENT_ID}/positions`),
			locals: {
				db,
				roles: [Role.CAN_MANAGE_EVENTS],
				user: { id: 'user-manager' },
				session: { userId: 'user-manager' },
				// IND_APP isn't in it, so what that position requires is unknown and anyone may be put on it
				positions: async () => [cmsPosition('IND_TWR')]
			},
			...extra
		}) as never;

	it('logs who a manager took off a position and who they put on it', async () => {
		const body = new FormData();
		body.set('positionId', 'IND_APP');
		body.set('userId', 'user-alex');

		await actions.updateAssignment(
			asManager({ request: new Request('https://site.example.test', { method: 'POST', body }) })
		);

		const { positionLog } = await visitAsEventManager();
		expect(positionLog.map((entry) => [entry.action, entry.userId, entry.byUserId]).sort()).toEqual(
			[
				['deselected', 'user-jane', 'user-manager'],
				['selected', 'user-alex', 'user-manager']
			]
		);
	});

	it('resyncs the bookings, says what still failed, and alerts bookings-alerts', async () => {
		await db
			.update(eventsTable)
			.set({
				isPublished: true,
				isRosterPublished: true,
				rosterType: 'open',
				endTime: new Date(Date.now() + 3 * 3600000)
			})
			.where(eq(eventsTable.id, EVENT_ID));
		const bookings = stubBookingsClient();
		const larry = fakeLarry();
		const manager = asManager({ platform: { env: { LARRY: larry } } }) as {
			locals: Record<string, unknown>;
		};
		manager.locals.bookings = bookings;

		// vNAS is mocked to answer nothing here, so the one assigned position can't be booked
		const result = (await actions.resyncBookings(manager as never)) as {
			resync: { level: string; message: string };
		};

		expect(result.resync.level).toBe('caution');
		expect(result.resync.message).toContain('1 booking still failed');
		const { bookingProblems } = await visitAsEventManager();
		expect(bookingProblems).toMatchObject([{ kind: BookingErrorKind.POSITION_DATA }]);
		expect(larry.queued).toHaveLength(1);
	});

	it('refuses to resync without the booking system', async () => {
		const result = (await actions.resyncBookings(asManager())) as {
			status: number;
		};
		expect(result.status).toBe(503);
	});
});
