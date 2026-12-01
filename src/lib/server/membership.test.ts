import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { usersTable } from '$lib/db/schema/users';
import type { Database } from '$lib/server/db';
import { seedMember, testDb } from '$lib/testing/db';
import { clearClientTokenCache } from './identity';
import { syncMemberships, syncUserMembership } from './membership';
import { logger } from './logger';

// The senior staff alert needs a webhook to send to
vi.mock('$env/dynamic/private', async (importOriginal) => {
	const original = await importOriginal<typeof import('$env/dynamic/private')>();
	return {
		env: {
			...original.env,
			DISCORD_WEBHOOK_SENIOR_STAFF_ALERTS: 'https://discord.test/webhook',
			IDENTITY_URL: 'https://identity.test',
			IDENTITY_API_CLIENT_ID: 'community-api',
			IDENTITY_API_CLIENT_SECRET: 'made-up-secret'
		}
	};
});

let db: Database;
let fetchMock: ReturnType<typeof vi.fn>;
let identityPatchStatus: number;

beforeEach(async () => {
	db = await testDb();
	clearClientTokenCache();
	identityPatchStatus = 204;
	// A fake identity and a fake Discord webhook behind fetch
	fetchMock = vi.fn(async (url: string) => {
		if (url === 'https://identity.test/oauth/token') {
			return Response.json({ access_token: 'token-1', expires_in: 3600 });
		}
		if (url.startsWith('https://identity.test/api/users/')) {
			return identityPatchStatus === 204
				? new Response(null, { status: 204 })
				: Response.json({ error: 'insufficient_scope' }, { status: identityPatchStatus });
		}
		return new Response(null, { status: 204 });
	});
	vi.stubGlobal('fetch', fetchMock);
	// A made-up person on the roster, with a site account that is not yet a controller
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Alex',
		lastName: 'Sample',
		rating: 'S3',
		certification: 'T-RC',
		user: { id: 'user-1', email: 'alex@example.test', membership: 'community' }
	});
});

afterEach(() => {
	// Spies are put back even when an assertion failed before the test restored them
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function becomeController() {
	const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, 'user-1') });
	await syncUserMembership(db, user!);
}

describe('a user who becomes a controller', () => {
	it('is made a controller', async () => {
		await becomeController();

		const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, 'user-1') });
		expect(user?.membership).toBe('controller');
	});

	it('sends the senior staff alert without a credential field', async () => {
		await becomeController();

		const webhookCalls = fetchMock.mock.calls.filter(
			([url]) => url === 'https://discord.test/webhook'
		);
		expect(webhookCalls).toHaveLength(1);
		const [, init] = webhookCalls[0] as [string, { body: string }];
		const [embed] = JSON.parse(init.body).embeds;
		expect(embed.title).toBe('Controller Membership');
		expect(embed.description).toContain('is now a controller');
		const names = embed.fields.map((field: { name: string }) => field.name);
		expect(names).toEqual(['Operating Initials']);
	});

	it('has its initials written to identity, then stored on the row', async () => {
		await becomeController();

		const patch = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/users/'));
		expect(patch?.[0]).toBe('https://identity.test/api/users/1000001');
		expect(JSON.parse((patch?.[1] as { body: string }).body)).toEqual({ operating_initials: 'SE' });
		const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, 'user-1') });
		expect(user?.operatingInitials).toBe('SE');
	});

	it('is given a pair of A to Z letters when the first its name makes is not one', async () => {
		await db.update(usersTable).set({ lastName: 'Jones Jr.' }).where(eq(usersTable.id, 'user-1'));

		await becomeController();

		const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, 'user-1') });
		expect(user?.operatingInitials).toBe('JR');
	});

	it('keeps the row unchanged and logs the error when identity refuses', async () => {
		identityPatchStatus = 403;
		const logged = vi.spyOn(logger, 'error').mockImplementation(() => {});

		await becomeController();

		const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, 'user-1') });
		expect(user?.operatingInitials).toBeNull();
		expect(logged).toHaveBeenCalledTimes(1);
		expect(String(logged.mock.calls[0][0])).toContain('1000001');
		logged.mockRestore();
	});
});

describe('a controller who leaves the roster', () => {
	it('keeps their operating initials through the bulk demotion', async () => {
		await seedMember(db, {
			cid: '1000002',
			firstName: 'Blake',
			lastName: 'Example',
			onRoster: false,
			user: {
				id: 'user-2',
				email: 'blake@example.test',
				membership: 'controller',
				operatingInitials: 'BE'
			}
		});

		await syncMemberships(db);

		const user = await db.query.usersTable.findFirst({ where: eq(usersTable.id, 'user-2') });
		expect(user?.membership).toBe('community');
		expect(user?.operatingInitials).toBe('BE');
		expect(
			fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/users/1000002'))
		).toEqual([]);
	});
});

const LOG_LEVELS = ['fatal', 'error', 'warn', 'log', 'info', 'success', 'debug', 'trace'] as const;

/** Spies on every level of the logger; each call to `lines()` lists what was logged so far. */
function spyOnLogger() {
	const spies = LOG_LEVELS.map((level) =>
		vi.spyOn(logger, level).mockImplementation(() => undefined as never)
	);
	return {
		lines: () => spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0]))),
		restore: () => spies.forEach((spy) => spy.mockRestore())
	};
}

const identityCalls = () =>
	fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://identity.test'));
const identityPatches = () =>
	fetchMock.mock.calls.filter(([url]) =>
		String(url).startsWith('https://identity.test/api/users/')
	);
const staffAlerts = () =>
	fetchMock.mock.calls.filter(([url]) => url === 'https://discord.test/webhook');
const rowOf = (id: string) => db.query.usersTable.findFirst({ where: eq(usersTable.id, id) });

/** A controller already on the roster and on the site, with no initials unless given. */
async function seedController(n: number, firstName: string, lastName: string, initials?: string) {
	// Alex, from beforeEach, would be promoted by a bulk sync; these tests are about the others
	await db.delete(usersTable).where(eq(usersTable.id, 'user-1'));
	await seedMember(db, {
		cid: `20000${n}`,
		firstName,
		lastName,
		user: {
			id: `ctrl-${n}`,
			email: `ctrl${n}@example.test`,
			membership: 'controller',
			operatingInitials: initials
		}
	});
}

describe('a new controller whose initials write is refused', () => {
	it('is given the initials by the next sync, with no second staff alert', async () => {
		identityPatchStatus = 403;
		const logs = spyOnLogger();
		await becomeController();
		expect((await rowOf('user-1'))?.operatingInitials).toBeNull();
		expect(staffAlerts()).toHaveLength(1);

		identityPatchStatus = 204;
		fetchMock.mockClear();
		await syncUserMembership(db, (await rowOf('user-1'))!);
		logs.restore();

		expect((await rowOf('user-1'))?.operatingInitials).toBe('SE');
		expect(identityPatches()).toHaveLength(1);
		expect(staffAlerts()).toEqual([]);
	});

	it('is retried by the bulk sync the same way', async () => {
		identityPatchStatus = 403;
		const logs = spyOnLogger();
		await syncMemberships(db);
		expect((await rowOf('user-1'))?.membership).toBe('controller');
		expect((await rowOf('user-1'))?.operatingInitials).toBeNull();

		identityPatchStatus = 204;
		fetchMock.mockClear();
		await syncMemberships(db);
		logs.restore();

		expect((await rowOf('user-1'))?.operatingInitials).toBe('SE');
		expect(staffAlerts()).toEqual([]);
	});
});

describe('a controller with no initials, on a roster sync', () => {
	it('is given a pair and logs only the granted line', async () => {
		await seedController(1, 'Casey', 'Placeholder');
		const logs = spyOnLogger();

		await syncUserMembership(db, (await rowOf('ctrl-1'))!);
		const lines = logs.lines();
		logs.restore();

		expect((await rowOf('ctrl-1'))?.operatingInitials).toBe('PR');
		expect(lines).toEqual([expect.stringContaining('Granted operating initials PR')]);
	});

	it('logs the error line and stays null when identity refuses', async () => {
		await seedController(1, 'Casey', 'Placeholder');
		identityPatchStatus = 403;
		const logs = spyOnLogger();

		await syncUserMembership(db, (await rowOf('ctrl-1'))!);
		const lines = logs.lines();
		logs.restore();

		expect((await rowOf('ctrl-1'))?.operatingInitials).toBeNull();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain('Could not write operating initials PR');
		expect(lines[0]).toContain('200001');
	});

	// Identity takes two letters A to Z and refuses anything else
	it.each([
		['a full stop', 'Casey', 'Jones Jr.', 'JR'],
		['an accent', 'Casey', 'André', 'AR']
	])(
		'is given the first pair of A to Z letters from a name with %s',
		async (_, first, last, pair) => {
			await seedController(1, first, last);

			await syncUserMembership(db, (await rowOf('ctrl-1'))!);

			expect((await rowOf('ctrl-1'))?.operatingInitials).toBe(pair);
			expect(identityPatches()).toHaveLength(1);
			expect(JSON.parse((identityPatches()[0][1] as { body: string }).body)).toEqual({
				operating_initials: pair
			});
		}
	);

	it('gets nothing written and nothing logged when its name makes no A to Z pair', async () => {
		await seedController(1, 'Łucja', 'Łoś');
		const logs = spyOnLogger();

		await syncUserMembership(db, (await rowOf('ctrl-1'))!);
		const lines = logs.lines();
		logs.restore();

		expect(lines).toEqual([]);
		expect(identityCalls()).toEqual([]);
		expect((await rowOf('ctrl-1'))?.operatingInitials).toBeNull();
	});

	it('gives two such controllers different pairs in one run', async () => {
		await seedController(1, 'Sam', 'Sample');
		await seedController(2, 'Sal', 'Sample');

		await syncMemberships(db);

		const pairs = [
			(await rowOf('ctrl-1'))?.operatingInitials,
			(await rowOf('ctrl-2'))?.operatingInitials
		];
		expect(pairs).toEqual(['SE', 'SL']);
	});

	it('gets nothing written and nothing logged when no pair is free', async () => {
		await seedController(1, 'Sam', 'Sample');
		// Every pair this name can make is held by someone else
		const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
		const taken = [...letters.map((l) => `A${l}`), ...letters.map((l) => `S${l}`)].filter(
			(pair) => pair !== 'SS'
		);
		for (const [i, pair] of taken.entries()) {
			await seedMember(db, {
				cid: `3${String(i).padStart(5, '0')}`,
				firstName: 'Other',
				lastName: 'Person',
				onRoster: false,
				user: {
					id: `held-${i}`,
					email: `held${i}@example.test`,
					membership: 'community',
					operatingInitials: pair
				}
			});
		}
		const user = (await rowOf('ctrl-1'))!;
		const logs = spyOnLogger();
		fetchMock.mockClear();
		const update = vi.spyOn(db, 'update');

		await syncUserMembership(db, user);
		const lines = logs.lines();
		logs.restore();

		expect(lines).toEqual([]);
		expect(identityCalls()).toEqual([]);
		expect(update).not.toHaveBeenCalled();
		expect((await rowOf('ctrl-1'))?.operatingInitials).toBeNull();

		// Not vacuous: once one of those pairs is free, the same sync grants it
		await db.delete(usersTable).where(eq(usersTable.id, `held-${taken.indexOf('SE')}`));
		await syncUserMembership(db, user);
		expect((await rowOf('ctrl-1'))?.operatingInitials).toBe('SE');
	});
});

describe('a controller who already has initials', () => {
	it('makes no identity call, no write and no log line on a roster sync', async () => {
		await seedController(1, 'Casey', 'Placeholder', 'CP');
		await seedController(2, 'Robin', 'Sample', 'RS');
		const logs = spyOnLogger();
		fetchMock.mockClear();

		await syncMemberships(db);
		const lines = logs.lines();
		logs.restore();

		expect(identityCalls()).toEqual([]);
		expect((await rowOf('ctrl-1'))?.operatingInitials).toBe('CP');
		expect((await rowOf('ctrl-2'))?.operatingInitials).toBe('RS');
		// Nothing but the sync's own summary lines
		expect(lines).toEqual([
			'Starting bulk membership sync...',
			'Demoted 0 users from controller to community',
			'Promoted 0 users from community to controller',
			'Bulk membership sync complete: 2 controllers synced'
		]);
	});

	it('is not given a pair again by a caller holding a stale user without them', async () => {
		await seedController(1, 'Casey', 'Placeholder', 'CP');
		const stale = { ...(await rowOf('ctrl-1'))!, operatingInitials: null };
		const logs = spyOnLogger();
		fetchMock.mockClear();

		await syncUserMembership(db, stale);
		const lines = logs.lines();
		logs.restore();

		expect(identityCalls()).toEqual([]);
		expect((await rowOf('ctrl-1'))?.operatingInitials).toBe('CP');
		expect(lines).toEqual([]);
	});
});
