import { beforeEach, describe, expect, it } from 'vitest';
import { eventBriefingsTable, eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { seedEvent, testDb } from '$lib/testing/db';
import { callLoad } from '$lib/testing/site';
import { Role } from '$lib/utils/permissions';
import { actions, load } from './+page.server';

const HOUR = 3600000;
const START = Math.floor(Date.now() / 1000) * 1000 + 72 * HOUR;
const TIME = new Date(START - HOUR);
const SESSION = {
	hasSession: 'on',
	sessionTime: TIME.toISOString(),
	sessionPlace: ' TeamSpeak, Event Briefing '
};

let db: Database;

beforeEach(async () => {
	db = await testDb();
	await seedEvent(db, { id: 'event-1', positions: [] });
	await db
		.update(eventsTable)
		.set({ startTime: new Date(START), endTime: new Date(START + 4 * HOUR) });
});

const event = (
	fields: Record<string, string> = {},
	roles: string[] = [Role.CAN_MANAGE_EVENTS]
) => ({
	locals: { db, roles, positions: async () => [] },
	params: { id: 'event-1' },
	url: new URL('https://flyindycenter.com/events/event-1'),
	request: new Request('https://flyindycenter.com/', {
		method: 'POST',
		body: new URLSearchParams({ text: 'Hello.', briefUrl: '', ...fields })
	})
});
const saveDraft = (fields: Record<string, string>) =>
	actions.saveBriefingDraft(event(fields) as never);
const kept = async () => (await db.select().from(eventBriefingsTable))[0];

describe("the briefing form's time and place", () => {
	it('are kept while ticked, come back to the form, and are dropped when unticked', async () => {
		await saveDraft(SESSION);
		const { briefing } = (await callLoad(load, event())) as { briefing: object };
		expect(briefing).toMatchObject({
			session: { time: TIME, place: 'TeamSpeak, Event Briefing' }
		});

		const { hasSession: _, ...left } = SESSION;
		await saveDraft(left);
		expect(await kept()).toMatchObject({ briefingTime: null, briefingPlace: null });
	});

	it.each([
		['no time', { sessionTime: '' }, 'sessionTime'],
		['a time that is not one', { sessionTime: 'soon' }, 'sessionTime'],
		['no place', { sessionPlace: ' ' }, 'sessionPlace'],
		['too long a place', { sessionPlace: 'x'.repeat(101) }, 'sessionPlace']
	])('are refused with %s', async (_, change, field) => {
		const result = await saveDraft({ ...SESSION, ...change });

		expect(result).toMatchObject({ status: 400 });
		const { errors } = (result as { data: { form: { errors: object } } }).data.form;
		expect(Object.keys(errors)).toEqual([field]);
		expect(await kept()).toBeUndefined();
	});

	it('go only to event managers', async () => {
		await saveDraft(SESSION);
		expect(JSON.stringify(await callLoad(load, event({}, [])))).not.toContain('TeamSpeak');
	});
});
