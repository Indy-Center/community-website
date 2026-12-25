import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { testDb } from '$lib/testing/db';
import { Role } from '$lib/utils/permissions';
import { actions as editActions, load as loadEdit } from './[id]/edit/+page.server';
import { actions as newActions } from './new/+page.server';

vi.mock('$lib/server/vatsim/vatsimDataClient', () => ({ fetchEvents: async () => [] }));

let db: Database;

beforeEach(async () => {
	db = await testDb();
});

const event = (id: string, fields: Record<string, string> = {}, roles = [Role.CAN_MANAGE_EVENTS]) =>
	({
		locals: { db, roles, user: { id: 'user-1' }, positions: async () => [] },
		params: { id },
		url: new URL('https://flyindycenter.com/events'),
		request: new Request('https://flyindycenter.com/events', {
			method: 'POST',
			body: new URLSearchParams({
				name: 'Example Fly-In',
				description: 'A made-up event.',
				type: 'home',
				rosterType: 'none',
				startTime: '2026-12-05T23:00:00.000Z',
				endTime: '2026-12-06T03:00:00.000Z',
				...fields
			})
		})
	}) as never;

const create = async (fields: Record<string, string>) => {
	await expect(newActions.default(event('', fields))).rejects.toMatchObject({ status: 302 });
	return (await db.select().from(eventsTable))[0];
};

describe("an event's booking link", () => {
	it('is kept when ticked, and off when not', async () => {
		const saved = await create({ bookingLink: 'on' });
		expect(saved.bookingLink).toBe(true);

		// The edit form starts from what was saved
		const { form } = (await loadEdit(event(saved.id))) as { form: { data: object } };
		expect(form.data).toMatchObject({ bookingLink: true });

		// An unticked box isn't sent at all
		await expect(editActions.default(event(saved.id))).rejects.toMatchObject({ status: 302 });
		expect((await db.select().from(eventsTable))[0].bookingLink).toBe(false);
	});

	it.each(['open', 'assigned'])('is never kept with an %s roster', async (rosterType) => {
		const saved = await create({ bookingLink: 'on', rosterType });
		expect(saved).toMatchObject({ rosterType, bookingLink: false });
	});
});
