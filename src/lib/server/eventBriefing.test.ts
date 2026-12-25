import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { eventBriefingsTable, eventPositionsTable, eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { cmsPosition } from '$lib/testing/bookings';
import { seedEvent, seedMember, testDb } from '$lib/testing/db';
import { fakeLarry, type FakeLarry } from '$lib/testing/larry';
import type { LarryBinding } from '$lib/server/larry';
import { DISCORD_LIMIT } from '$lib/utils/briefing';
import {
	briefingDraft,
	clearBriefing,
	refreshBriefing,
	saveBriefingDraft,
	sendBriefing,
	sessionOf
} from './eventBriefing';

// Every member, position and Discord ID here is made up; the repository is public.
const EVENT_ID = 'event-1';
const ORIGIN = 'https://flyindycenter.com';
const crw = { id: 'CRW', name: 'Charleston ATCT', parent: null };
const catalogue = [
	cmsPosition('CRW_TWR', { id: 'crw-twr', shortName: 'LC', facility: crw }),
	cmsPosition('CRW_GND', { id: 'crw-gnd', shortName: 'GC', facility: crw })
];

let db: Database;
let larry: FakeLarry;

const binding = () => larry as unknown as LarryBinding;
const send = (text = 'Expect heavy arrivals.', briefUrl: string | null = null) =>
	sendBriefing(binding(), db, catalogue, EVENT_ID, { text, briefUrl }, ORIGIN);
const draft = (text = 'Still writing.', briefUrl: string | null = null) =>
	saveBriefingDraft(db, EVENT_ID, { text, briefUrl });
const refresh = () => refreshBriefing(binding(), db, async () => catalogue, EVENT_ID, ORIGIN);
// Moves the event to start and end this many hours from now
const setEventHours = (start: number, end: number) =>
	db
		.update(eventsTable)
		.set({
			startTime: new Date(Date.now() + start * 3600000),
			endTime: new Date(Date.now() + end * 3600000)
		})
		.where(eq(eventsTable.id, EVENT_ID));
const saved = () =>
	db.query.eventBriefingsTable.findFirst({ where: eq(eventBriefingsTable.eventId, EVENT_ID) });

beforeEach(async () => {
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
		user: { id: 'user-alex', email: 'alex@private.example.test', preferredName: 'Al Sample' }
	});
	await seedEvent(db, {
		id: EVENT_ID,
		positions: [
			{ position: 'crw-twr', userId: 'user-jane' },
			{ position: 'crw-gnd', userId: null }
		]
	});
	// Briefings are for events still to come
	await setEventHours(48, 51);
	larry = fakeLarry({
		discordByCid: {
			1000001: { id: '100000000000000001', source: 'linked', inServer: true },
			1000002: { id: '100000000000000002', source: 'vatusa', inServer: false }
		}
	});
});

describe('saveBriefingDraft', () => {
	it('keeps the text and link without posting anything', async () => {
		expect(await draft('Still writing.', 'https://example.test/brief.pdf')).toEqual({ ok: true });

		expect(larry.sent).toEqual([]);
		expect(await saved()).toMatchObject({
			text: 'Still writing.',
			briefUrl: 'https://example.test/brief.pdf',
			messageIds: [],
			sentAt: null
		});
	});

	it('takes later changes to the draft', async () => {
		await draft('First go.');
		await draft('Second go.');

		expect((await saved())?.text).toBe('Second go.');
	});

	it('refuses once the briefing is posted, so the post and what is kept stay the same', async () => {
		await send('Posted.');

		expect(await draft('Not posted.')).toMatchObject({ ok: false, status: 409 });
		expect((await saved())?.text).toBe('Posted.');
	});

	it('refuses an event that has ended', async () => {
		await setEventHours(-5, -2);

		expect(await draft()).toMatchObject({ ok: false, status: 400 });
		expect(await saved()).toBeUndefined();
	});
});

describe('sendBriefing', () => {
	it('posts mentioning each controller by their position, pinging only them', async () => {
		const result = await send('Expect heavy arrivals.', 'https://example.test/brief.pdf');

		expect(result).toEqual({ ok: true, missed: [] });
		expect(larry.roleSyncs).toEqual([]);
		expect(larry.sent).toHaveLength(1);
		const [post] = larry.sent;
		expect(post.channel).toBe('controller-announcements');
		expect(post.allowedMentions).toEqual({ users: ['100000000000000001'] });
		expect(post.buttons).toEqual([{ label: 'Open brief', url: 'https://example.test/brief.pdf' }]);
		expect(post.content).toMatch(/^# \[Example Fly-In\]/);
		expect(post.content).toContain('Expect heavy arrivals.');
		expect(post.content).toContain('## __CRW__\nLC - <@100000000000000001>\nGC - Vacant');

		expect(await saved()).toMatchObject({
			text: 'Expect heavy arrivals.',
			briefUrl: 'https://example.test/brief.pdf',
			messageIds: ['message-1']
		});
	});

	it('names, without pinging, controllers not in the server or with nothing linked', async () => {
		await db
			.update(eventPositionsTable)
			.set({ userId: 'user-alex' })
			.where(eq(eventPositionsTable.position, 'crw-gnd'));

		expect(await send()).toEqual({ ok: true, missed: ['Al Sample'] });
		expect(larry.sent[0].content).toContain('GC - Al Sample');
		expect(larry.sent[0].allowedMentions).toEqual({ users: ['100000000000000001'] });
	});

	it('sends a saved draft as a first send, pinging the roster', async () => {
		await draft('Drafted.');
		await send('Drafted, then finished.');

		expect(larry.sent).toHaveLength(1);
		expect(larry.sent[0].allowedMentions).toEqual({ users: ['100000000000000001'] });
		const row = await saved();
		expect(row).toMatchObject({ text: 'Drafted, then finished.', messageIds: ['message-1'] });
		expect(row?.sentAt).toBeInstanceOf(Date);
	});

	it('edits the post when sent again, without pinging or posting anew', async () => {
		await send();
		await send('New plan.', null);

		expect(larry.sent).toHaveLength(1);
		expect(larry.edited).toMatchObject([
			{ messageId: 'message-1', queued: false, buttons: [], allowedMentions: { parse: [] } }
		]);
		expect(larry.edited[0].content).toContain('New plan.');
		expect(await saved()).toMatchObject({ text: 'New plan.', briefUrl: null });
	});

	it('refuses a briefing too long for one message, and posts nothing', async () => {
		const result = await send('x'.repeat(DISCORD_LIMIT));

		expect(result).toMatchObject({ ok: false, status: 400 });
		expect(larry.sent).toEqual([]);
	});

	it("saves nothing when Discord won't take the post", async () => {
		larry = fakeLarry({ postError: new Error('Unknown Channel') });

		expect(await send()).toMatchObject({ ok: false, status: 502 });
		expect(await saved()).toBeUndefined();
	});

	it('refuses an event that has ended', async () => {
		await setEventHours(-5, -2);

		expect(await send()).toMatchObject({ ok: false, status: 400 });
		expect(larry.sent).toEqual([]);
	});

	it("says so when there's no Larry", async () => {
		const result = await sendBriefing(
			undefined,
			db,
			catalogue,
			EVENT_ID,
			{ text: 'Hi', briefUrl: null },
			ORIGIN
		);

		expect(result).toMatchObject({ ok: false, status: 503 });
	});
});

describe("a briefing's time and place", () => {
	const session = (hoursAhead = 47, place = 'TeamSpeak, Event Briefing') => ({
		time: new Date(Math.floor(Date.now() / 1000) * 1000 + hoursAhead * 3600000),
		place
	});
	const input = (at: ReturnType<typeof session> | null, text = 'Expect heavy arrivals.') => ({
		text,
		briefUrl: null,
		session: at
	});
	const sendWith = (value: ReturnType<typeof input>) =>
		sendBriefing(binding(), db, catalogue, EVENT_ID, value, ORIGIN);
	const LINE = /\nVerbal Brief at <t:\d+:f> \(<t:\d+:R>\): TeamSpeak, Event Briefing\n/;

	it('is kept with a draft, then posted', async () => {
		const at = session();
		expect(await saveBriefingDraft(db, EVENT_ID, input(at))).toEqual({ ok: true });
		expect(sessionOf(await saved())).toEqual(at);
		expect(larry.sent).toEqual([]);

		expect(await sendWith(input(at))).toMatchObject({ ok: true });
		expect(larry.sent[0].content).toMatch(LINE);
	});

	it('stays in the post through a roster change, and goes when it is removed', async () => {
		await sendWith(input(session()));
		await refresh();
		expect(larry.edited.at(-1)?.content).toMatch(LINE);

		await sendWith(input(null));
		expect(larry.edited.at(-1)?.content).not.toContain('Verbal Brief');
		expect(sessionOf(await saved())).toBeNull();
	});

	it('is refused after the event starts, as a draft or a post', async () => {
		const late = input(session(49));

		expect(await saveBriefingDraft(db, EVENT_ID, late)).toMatchObject({ ok: false, status: 400 });
		expect(await sendWith(late)).toMatchObject({ ok: false, status: 400 });
		expect(larry.sent).toEqual([]);
		expect(await saved()).toBeUndefined();
	});

	it("counts toward Discord's limit", async () => {
		const { fixed } = briefingDraft(
			(await db.query.eventsTable.findFirst())!,
			[
				{ positionId: 'crw-twr', holder: { cid: '1000001', name: 'Jane Doe' } },
				{ positionId: 'crw-gnd', holder: null }
			],
			catalogue,
			ORIGIN,
			new Map([['1000001', '100000000000000001']])
		);
		const full = 'x'.repeat(DISCORD_LIMIT - fixed - 2);

		expect(await sendWith(input(session(), full))).toMatchObject({ ok: false, status: 400 });
		expect(await sendWith(input(null, full))).toMatchObject({ ok: true });
	});
});

describe('refreshBriefing', () => {
	it('does nothing for an event with no briefing out', async () => {
		await refresh();

		expect(larry.edited).toEqual([]);
	});

	it('leaves a draft alone: nothing is posted until someone sends it', async () => {
		await draft();

		await refresh();

		expect(larry.sent).toEqual([]);
		expect(larry.edited).toEqual([]);
	});

	it('queues an edit of the post after a roster change, pinging nobody', async () => {
		await send();
		await db
			.update(eventPositionsTable)
			.set({ userId: null })
			.where(eq(eventPositionsTable.position, 'crw-twr'));
		await db
			.update(eventPositionsTable)
			.set({ userId: 'user-jane' })
			.where(eq(eventPositionsTable.position, 'crw-gnd'));

		await refresh();

		expect(larry.edited).toHaveLength(1);
		expect(larry.edited[0]).toMatchObject({
			messageId: 'message-1',
			queued: true,
			allowedMentions: { parse: [] }
		});
		expect(larry.edited[0].content).toContain('LC - Vacant\nGC - <@100000000000000001>');
	});

	it('leaves the post alone once the event has ended', async () => {
		await send();
		await setEventHours(-5, -2);
		await db
			.update(eventPositionsTable)
			.set({ userId: null })
			.where(eq(eventPositionsTable.position, 'crw-twr'));

		await refresh();

		expect(larry.edited).toEqual([]);
	});

	it('follows a new name and start time', async () => {
		await send();
		await db
			.update(eventsTable)
			.set({ name: 'Renamed Fly-In' })
			.where(eq(eventsTable.id, EVENT_ID));

		await refresh();

		expect(larry.edited[0].content).toContain('# [Renamed Fly-In]');
	});

	it('moves the roster to a second message when it outgrows the first, and back', async () => {
		await send('x'.repeat(DISCORD_LIMIT - 300));
		const extra = Array.from({ length: 12 }, (_, i) => ({
			eventId: EVENT_ID,
			position: `extra-${i}`,
			userId: null
		}));
		await db.insert(eventPositionsTable).values(extra);

		await refresh();

		expect(larry.sent).toHaveLength(2);
		expect(larry.sent[1].allowedMentions).toEqual({ parse: [] });
		expect((await saved())?.messageIds).toEqual(['message-1', 'message-2']);

		await db.delete(eventPositionsTable).where(eq(eventPositionsTable.eventId, EVENT_ID));
		await refresh();

		expect(larry.deleted).toEqual([
			{ channel: 'controller-announcements', messageId: 'message-2', queued: true }
		]);
		expect((await saved())?.messageIds).toEqual(['message-1']);
	});

	it('names everyone when Larry cannot say who has Discord, and never throws', async () => {
		await send();
		larry = fakeLarry({ links: new Error('Larry is down') });

		await expect(refresh()).resolves.toBeUndefined();
		expect(larry.edited[0].content).toContain('LC - Jane Doe');
	});
});

describe('clearBriefing', () => {
	it('forgets the briefing and leaves the post', async () => {
		await send();

		await clearBriefing(db, EVENT_ID);

		expect(larry.deleted).toEqual([]);
		expect(await saved()).toBeUndefined();
	});
});

describe('a briefing for a roster with shifts', () => {
	beforeEach(async () => {
		await db
			.update(eventPositionsTable)
			.set({ shiftId: 's1', shiftStart: new Date(0), shiftEnd: new Date(3600000) })
			.where(eq(eventPositionsTable.position, 'crw-twr'));
	});

	it('posts the briefing, then the roster, pinging from the roster', async () => {
		await send('Hello.');

		expect(larry.sent).toHaveLength(2);
		expect(larry.sent[0].content).not.toContain('Vacant');
		expect(larry.sent[0].allowedMentions).toEqual({ users: [] });
		expect(larry.sent[1].content).toContain('# <t:0:f> – <t:3600:t>');
		expect(larry.sent[1].allowedMentions).toEqual({ users: ['100000000000000001'] });
		expect((await saved())?.messageIds).toEqual(['message-1', 'message-2']);
	});

	it('takes down what it sent when the roster cannot be posted', async () => {
		const sendOne = larry.send;
		let calls = 0;
		larry.send = async (message) => {
			if (++calls === 2) throw new Error('Unavailable');
			return sendOne(message);
		};
		const deleted: string[] = [];
		larry.enqueueDelete = async ({ messageId }) => {
			deleted.push(messageId);
		};

		expect(await send('Hello.')).toMatchObject({ ok: false, status: 502 });
		expect(deleted).toEqual(['message-1']);
		expect(await saved()).toBeUndefined();
	});
});
