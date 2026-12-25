import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
	eventPositionRequestsTable,
	eventPositionsTable,
	eventsTable
} from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import type { CmsPosition } from '$lib/types/bookings';
import { seedEvent, seedMember, testDb, type SeedMember } from '$lib/testing/db';
import { callLoad } from '$lib/testing/site';
import { actions, load } from './+page.server';

vi.mock('$lib/server/vatsim/vnasDataClient.js', () => ({
	fetchArtccInformation: async () => null
}));

const EVENT_ID = 'event-1';

// The catalogue's own requirements are deliberately empty: the SOP's rules must be what counts
const position = (id: string, callsign: string): CmsPosition => ({
	id,
	callsign,
	name: callsign,
	shortName: null,
	radioName: callsign,
	frequency: 120000000,
	retired: false,
	starred: true,
	facility: { id: 'IND', name: 'Indianapolis', parent: null },
	requiredCredentials: []
});
const CATALOGUE = [
	position('id-gnd', 'IND_GND'),
	position('id-simple-twr', 'EVV_TWR'),
	position('id-twr', 'IND_TWR'),
	position('id-app', 'IND_APP'),
	position('id-ctr', 'IND_83_CTR'),
	position('id-tmu', 'ZID_TMU')
];

let db: Database;

beforeEach(async () => {
	db = await testDb();
	await seedEvent(db, {
		id: EVENT_ID,
		positions: [...CATALOGUE.map(({ id }) => id), 'id-unlisted'].map((id) => ({
			position: id,
			userId: null
		}))
	});
	await db.update(eventsTable).set({
		rosterType: 'open',
		startTime: new Date(Date.now() + 7 * 86_400_000),
		endTime: new Date(Date.now() + 7 * 86_400_000 + 3_600_000)
	});
});

type Who = Pick<SeedMember, 'certification' | 'endorsements' | 'onRoster'> & {
	membership?: 'basic' | 'community' | 'controller';
};

async function signIn({ membership = 'controller', ...member }: Who) {
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Jane',
		lastName: 'Doe',
		...member,
		user: { id: 'user-jane', email: 'jane@private.example.test', membership }
	});
	return { id: 'user-jane', cid: '1000001', membership };
}

type User = Awaited<ReturnType<typeof signIn>>;

const event = (user: User, catalogue: CmsPosition[], body: Record<string, string> = {}) => ({
	locals: {
		db,
		roles: [],
		user,
		session: { userId: user.id },
		positions: async () => catalogue
	},
	params: { id: EVENT_ID },
	url: new URL(`https://flyindycenter.com/events/${EVENT_ID}`),
	request: new Request('https://flyindycenter.com/', {
		method: 'POST',
		body: new URLSearchParams(body)
	})
});

const signUp = (user: User, positionId: string, catalogue = CATALOGUE) =>
	actions.signUpForPosition(
		event(user, catalogue, { position: positionId }) as unknown as Parameters<
			typeof actions.signUpForPosition
		>[0]
	);

const requestOne = (user: User) =>
	actions.requestPosition(
		event(user, CATALOGUE, { comments: 'Any' }) as unknown as Parameters<
			typeof actions.requestPosition
		>[0]
	);

const holder = async (positionId: string) =>
	(
		await db.query.eventPositionsTable.findFirst({
			where: and(
				eq(eventPositionsTable.eventId, EVENT_ID),
				eq(eventPositionsTable.position, positionId)
			)
		})
	)?.userId;

const offered = async (user: User) =>
	(
		(await callLoad(load, event(user, CATALOGUE))) as Exclude<
			Awaited<ReturnType<typeof load>>,
			void
		>
	).certifiedPositions;

describe('signing up for an event position', () => {
	it.each([
		['a ground certification covers ground only', 'A-GC', [], ['id-gnd', 'id-tmu']],
		['S-LC adds the simple towers', 'A-GC', ['S-LC'], ['id-gnd', 'id-simple-twr', 'id-tmu']],
		[
			'E-RC without T2-CTR covers all but center',
			'E-RC',
			[],
			CATALOGUE.map((p) => p.id).filter((id) => id !== 'id-ctr')
		],
		['E-RC with T2-CTR covers center too', 'E-RC', ['T2-CTR'], CATALOGUE.map((p) => p.id)]
	])('%s, on the page and in the action', async (_, certification, endorsements, allowed) => {
		const user = await signIn({ certification, endorsements });
		expect((await offered(user)).toSorted()).toEqual([...allowed].toSorted());

		for (const { id } of CATALOGUE) {
			const result = await signUp(user, id);
			if (allowed.includes(id)) expect(result).toEqual({ success: true });
			else expect(result).toMatchObject({ status: 403 });
			expect(await holder(id)).toBe(allowed.includes(id) ? user.id : null);
			// One position per person: free it before trying the next
			await db.update(eventPositionsTable).set({ userId: null });
		}
	});

	it.each<[string, Who]>([
		['someone not on the roster', { onRoster: false, membership: 'basic' }],
		['a rostered controller with no certification', { certification: null }],
		[
			'a certified member who is not a controller',
			{ certification: 'E-RC', membership: 'community' }
		]
	])('refuses %s, even where nothing in particular is required', async (_, who) => {
		const user = await signIn(who);

		expect(await offered(user)).toEqual([]);
		expect(await signUp(user, 'id-tmu')).toMatchObject({ status: 403 });
		expect(await holder('id-tmu')).toBeNull();
	});

	it('refuses a position the catalogue lacks, and everything while it has no catalogue', async () => {
		const user = await signIn({ certification: 'E-RC', endorsements: ['T2-CTR'] });

		expect(await signUp(user, 'id-unlisted')).toMatchObject({ status: 403 });
		expect(await signUp(user, 'id-gnd', [])).toMatchObject({ status: 503 });
		expect(await holder('id-gnd')).toBeNull();
	});
});

describe('positions other people hold, and rosters that are not open', () => {
	const unassign = (user: User, positionId: string) =>
		actions.unassignFromPosition(
			event(user, CATALOGUE, { position: positionId }) as unknown as Parameters<
				typeof actions.unassignFromPosition
			>[0]
		);
	const hold = (positionId: string, userId: string) =>
		db
			.update(eventPositionsTable)
			.set({ userId })
			.where(eq(eventPositionsTable.position, positionId));

	it('never takes or clears a position someone else holds', async () => {
		const user = await signIn({ certification: 'E-RC' });
		await hold('id-gnd', 'user-other');

		expect(await signUp(user, 'id-gnd')).toMatchObject({ status: 409 });
		expect(await unassign(user, 'id-gnd')).toMatchObject({ status: 403 });
		expect(await holder('id-gnd')).toBe('user-other');
	});

	it('gives each person one position per event, even when they ask for two at once', async () => {
		const user = await signIn({ certification: 'E-RC' });

		const results = await Promise.all([signUp(user, 'id-gnd'), signUp(user, 'id-twr')]);
		expect(results.filter((result) => 'success' in result)).toHaveLength(1);
		expect(await signUp(user, 'id-app')).toMatchObject({
			status: 409,
			data: { error: 'You already have a position for this event' }
		});

		const held = await db.query.eventPositionsTable.findMany({
			where: eq(eventPositionsTable.userId, user.id)
		});
		expect(held).toHaveLength(1);
	});

	it("doesn't count a position on another event", async () => {
		const user = await signIn({ certification: 'E-RC' });
		await seedEvent(db, { id: 'event-2', positions: [{ position: 'id-gnd', userId: user.id }] });

		expect(await signUp(user, 'id-twr')).toEqual({ success: true });
	});

	it('lets a controller give up their own position', async () => {
		const user = await signIn({ certification: 'E-RC' });
		await hold('id-gnd', user.id);

		expect(await unassign(user, 'id-gnd')).toEqual({ success: true });
		expect(await holder('id-gnd')).toBeNull();
	});

	it.each([
		['an assigned roster', { rosterType: 'assigned' as const }],
		['a roster not yet released', { isRosterPublished: false }],
		['an event under 24 hours away', { startTime: new Date(Date.now() + 23 * 3_600_000) }]
	])('allows neither signing up nor giving up on %s', async (_, change) => {
		const user = await signIn({ certification: 'E-RC' });
		await hold('id-twr', user.id);
		await db.update(eventsTable).set(change);

		expect(await signUp(user, 'id-gnd')).toMatchObject({ status: 400 });
		expect(await unassign(user, 'id-twr')).toMatchObject({ status: 400 });
		expect(await holder('id-twr')).toBe(user.id);
		expect(await holder('id-gnd')).toBeNull();
	});
});

describe('requesting a position on an assigned roster', () => {
	beforeEach(async () => {
		await db.update(eventsTable).set({ rosterType: 'assigned', isRosterPublished: false });
	});

	it('takes a request from a certified controller', async () => {
		expect(await requestOne(await signIn({ certification: 'S-GC' }))).toEqual({ success: true });
		expect(await db.select().from(eventPositionRequestsTable)).toHaveLength(1);
	});

	it.each<[string, Who]>([
		['someone not on the roster', { onRoster: false, membership: 'basic' }],
		['a controller with no certification', { certification: null }]
	])('refuses %s', async (_, who) => {
		expect(await requestOne(await signIn(who))).toMatchObject({ status: 403 });
		expect(await db.select().from(eventPositionRequestsTable)).toHaveLength(0);
	});
});
