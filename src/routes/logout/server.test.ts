import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { userSessionsTable } from '$lib/db/schema/users';
import type { Database } from '$lib/server/db';
import { logger } from '$lib/server/logger';
import { createSession, validateSessionToken } from '$lib/server/session';
import { seedMember, testDb } from '$lib/testing/db';
import { GET } from './+server';

const settings = vi.hoisted(() => ({
	AUTH_PROVIDER: 'identity',
	IDENTITY_URL: 'https://identity.test'
}));

vi.mock('$env/dynamic/private', async (importOriginal) => {
	const original = await importOriginal<typeof import('$env/dynamic/private')>();
	return { env: Object.assign(settings, { ...original.env, ...settings }) };
});

const EVERYWHERE = 'https://identity.test/logout?return_url=https%3A%2F%2Fflyindycenter.com%2F';

let db: Database;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	settings.AUTH_PROVIDER = 'identity';
	db = await testDb();
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Jordan',
		lastName: 'Sample',
		user: { id: 'user-jordan', email: 'jordan@private.example.test' }
	});
	fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
	vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Signs out, with a session or none: where it redirects, and the cookies it sets. */
async function signOut(signedIn: boolean) {
	let session = null;
	if (signedIn) {
		await createSession('token', 'user-jordan', db, { identityToken: 'identity-token' });
		({ session } = await validateSessionToken('token', db));
		expect(session).not.toBeNull();
	}
	const cookies = { set: vi.fn() };
	const event = {
		url: new URL('https://flyindycenter.com/logout'),
		locals: { session, db },
		cookies
	} as unknown as RequestEvent;
	const thrown = await GET(event).catch((thrown: unknown) => thrown);
	expect(thrown).toMatchObject({ status: 302 });
	return { location: (thrown as { location: string }).location, cookies };
}

const sessions = () => db.select().from(userSessionsTable).all();

describe('/logout', () => {
	it('ends the session here, then signs out of every app through identity', async () => {
		const { location, cookies } = await signOut(true);

		expect(location).toBe(EVERYWHERE);
		expect(await sessions()).toEqual([]);
		expect(cookies.set).toHaveBeenCalledWith('session', '', expect.objectContaining({ maxAge: 0 }));
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe('https://identity.test/oauth/revoke');
		expect(String(init.body)).toBe('token=identity-token');
	});

	it('signs out of every app with no session here', async () => {
		expect((await signOut(false)).location).toBe(EVERYWHERE);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('still ends the session here when identity cannot be reached', async () => {
		const logged = vi.spyOn(logger, 'error').mockImplementation(() => {});
		fetchMock.mockRejectedValue(new TypeError('fetch failed'));

		const { location, cookies } = await signOut(true);

		expect(location).toBe(EVERYWHERE);
		expect(await sessions()).toEqual([]);
		expect(cookies.set).toHaveBeenCalled();
		expect(logged).toHaveBeenCalled();
	});

	it('returns to the home page when sign-in is not through identity', async () => {
		settings.AUTH_PROVIDER = 'connect';

		expect((await signOut(false)).location).toBe('/');
	});
});
