import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { BANNER_MAX_MB } from '$lib/config/events';
import { eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { testDb } from '$lib/testing/db';
import { Role } from '$lib/utils/permissions';
import { actions as editActions } from '../../routes/events/[id]/edit/+page.server';
import { actions as newActions } from '../../routes/events/new/+page.server';

vi.mock('$lib/server/vatsim/vatsimDataClient', () => ({ fetchEvents: async () => [] }));

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const WEBP = [...'RIFF....WEBP'].map((c) => c.charCodeAt(0));
const OLD = 'https://elsewhere.example.test/old.png';
const BANNERS = 'https://banners.example.test';

let db: Database;
let put: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	db = await testDb();
	put = vi.fn(async () => null);
	await db.insert(eventsTable).values({
		id: 'a',
		name: 'Event a',
		type: 'home',
		rosterType: 'none',
		description: 'A made-up event.',
		bannerUrl: OLD,
		startTime: new Date('2027-01-10T20:00:00Z'),
		endTime: new Date('2027-01-10T23:00:00Z')
	});
});

const image = (bytes: number[], name = 'banner') => new File([new Uint8Array(bytes)], name);

function request(banner?: File, { roles = [Role.CAN_MANAGE_EVENTS] as string[], name = 'A' } = {}) {
	const body = new FormData();
	const fields = {
		name,
		type: 'home',
		rosterType: 'none',
		description: 'A made-up event.',
		bannerUrl: OLD,
		startTime: '2027-01-10T20:00:00.000Z',
		endTime: '2027-01-10T23:00:00.000Z'
	};
	for (const [key, value] of Object.entries(fields)) body.set(key, value);
	if (banner) body.set('banner', banner);
	return {
		params: { id: 'a' },
		url: new URL('https://site.example.test/events/a/edit'),
		locals: { db, roles, user: { id: 'manager' }, positions: async () => [] },
		platform: { env: { EVENT_BANNERS: { put }, EVENT_BANNERS_URL: BANNERS } },
		request: new Request('https://site.example.test', { method: 'POST', body })
	} as never;
}

/** A successful save redirects; a refused one answers with the form. */
const saved = { status: 302 };
const refused = (error: RegExp) => ({
	status: 400,
	data: { form: { errors: { bannerUrl: [expect.stringMatching(error)] } } }
});
const bannerUrl = async () =>
	(await db.query.eventsTable.findFirst({ where: eq(eventsTable.id, 'a') }))?.bannerUrl;

describe('uploading an event banner', () => {
	it.each([
		['png', 'image/png', PNG],
		['jpg', 'image/jpeg', JPEG],
		['webp', 'image/webp', WEBP]
	])('stores a %s and saves its public URL', async (extension, contentType, bytes) => {
		await expect(editActions.default(request(image(bytes)))).rejects.toMatchObject(saved);

		const [key, , options] = put.mock.calls[0];
		expect(key).toMatch(new RegExp(`^a/[0-9A-Z]{26}\\.${extension}$`));
		expect(options.httpMetadata.contentType).toBe(contentType);
		expect(await bannerUrl()).toBe(`${BANNERS}/${key}`);
	});

	it('files a new event’s banner under that event', async () => {
		await expect(
			newActions.default(request(image(PNG), { name: 'Brand new' }))
		).rejects.toMatchObject(saved);

		const event = await db.query.eventsTable.findFirst({
			where: eq(eventsTable.name, 'Brand new')
		});
		const [key] = put.mock.calls[0];
		expect(key.startsWith(`${event?.id}/`)).toBe(true);
		expect(event?.bannerUrl).toBe(`${BANNERS}/${key}`);
	});

	it('keeps the URL when no file is chosen', async () => {
		await expect(editActions.default(request(new File([], '')))).rejects.toMatchObject(saved);
		expect(put).not.toHaveBeenCalled();
		expect(await bannerUrl()).toBe(OLD);
	});

	it('refuses what isn’t an image, whatever it is called, and what is too big', async () => {
		const svg = new File(['<svg onload="alert(1)"/>'], 'banner.png', { type: 'image/png' });
		expect(await editActions.default(request(svg))).toMatchObject(refused(/JPEG, PNG or WebP/));

		const big = new File([new Uint8Array(PNG), new Uint8Array(BANNER_MAX_MB * 1024 * 1024)], 'b');
		expect(await editActions.default(request(big))).toMatchObject(refused(/5 MB or less/));
		expect(put).not.toHaveBeenCalled();
		expect(await bannerUrl()).toBe(OLD);
	});

	it('saves nothing when the bucket fails', async () => {
		put.mockRejectedValue(new Error('R2 is down'));
		expect(await editActions.default(request(image(PNG)))).toMatchObject(refused(/Try again/));
		expect(await bannerUrl()).toBe(OLD);
	});

	it('uploads nothing for someone who can’t manage events, or a form with other mistakes', async () => {
		await expect(editActions.default(request(image(PNG), { roles: [] }))).rejects.toMatchObject(
			saved
		);
		expect(await editActions.default(request(image(PNG), { name: '' }))).toMatchObject({
			status: 400
		});
		expect(put).not.toHaveBeenCalled();
	});
});
