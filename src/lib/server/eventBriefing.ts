import { eq } from 'drizzle-orm';
import type { LinkButton } from '@indy-center/indy-larry-worker';
import {
	eventBriefingsTable,
	eventPositionsTable,
	eventsTable,
	type Event,
	type EventBriefing
} from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { errorMessage, LarryChannel, readLinks, type LarryBinding } from '$lib/server/larry';
import { logger } from '$lib/server/logger';
import { shownMember, shownMemberQuery } from '$lib/members';
import type { CmsPosition } from '$lib/types/bookings';
import {
	briefingLength,
	composeBriefing,
	DISCORD_LIMIT,
	fixedLength,
	mentionedUsers,
	rosterSections,
	type BriefingEvent,
	type BriefingSession,
	type RosterEntry
} from '$lib/utils/briefing';
import { shiftOf, type ShiftTimes } from '$lib/utils/shifts';

const CHANNEL = LarryChannel.CONTROLLER_ANNOUNCEMENTS;

/** A rostered controller: whose Discord account to mention, and their name otherwise. */
type Holder = { cid: string; name: string };

/** Everything a briefing is built from, fetched together. */
export async function fetchBriefingInputs(db: Database, eventId: string) {
	const [event, positions, briefing] = await Promise.all([
		db.query.eventsTable.findFirst({ where: eq(eventsTable.id, eventId) }),
		db.query.eventPositionsTable.findMany({
			where: eq(eventPositionsTable.eventId, eventId),
			columns: { position: true, shiftId: true, shiftStart: true, shiftEnd: true },
			with: { user: shownMemberQuery }
		}),
		db.query.eventBriefingsTable.findFirst({ where: eq(eventBriefingsTable.eventId, eventId) })
	]);
	return {
		event,
		briefing,
		roster: positions.map(({ position, user, ...slot }) => ({
			positionId: position,
			shift: shiftOf(slot),
			holder: user ? { cid: user.cid, name: shownMember(user).name } : null
		}))
	};
}

/** The roster with each position's holder, as `fetchBriefingInputs` and the event page read it. */
export type BriefingRoster = {
	positionId: string;
	holder: Holder | null;
	shift?: ShiftTimes | null;
}[];

/** Whether a briefing has been posted, rather than only saved as a draft. */
export const isPosted = (briefing: EventBriefing | undefined) => !!briefing?.sentAt;

/**
 * What the post says before the briefing: the event, and the roster's sections. `discordIds`
 * maps a controller's CID to the account to mention; without it (the event page, which reads no
 * accounts) each controller is counted at the longest they could be.
 */
export function briefingDraft(
	event: Pick<Event, 'id' | 'name' | 'startTime'>,
	roster: BriefingRoster,
	catalogue: CmsPosition[],
	origin: string,
	discordIds?: Map<string, string>
) {
	const entries: RosterEntry[] = roster.map(({ positionId, holder, shift }) => ({
		positionId,
		shift,
		holder: holder && {
			name: holder.name,
			discordId: discordIds ? (discordIds.get(holder.cid) ?? null) : undefined
		}
	}));
	const briefingEvent: BriefingEvent = {
		name: event.name,
		startTime: event.startTime,
		url: `${origin}/events/${event.id}`,
		rosterApart: roster.some(({ shift }) => shift)
	};
	const sections = rosterSections(entries, catalogue);
	return { briefingEvent, sections, fixed: fixedLength(briefingEvent, sections) };
}

// Each controller once, however many positions they hold
const holdersOf = (roster: BriefingRoster) => [
	...new Map(roster.flatMap(({ holder }) => (holder ? [[holder.cid, holder]] : []))).values()
];

/**
 * The Discord account of each rostered controller who has one in the server, by CID, and the
 * names of those who don't (nothing linked, not in the server, or Larry couldn't say): the post
 * names them instead of mentioning them.
 */
async function readDiscordAccounts(larry: LarryBinding, roster: BriefingRoster) {
	const holders = holdersOf(roster);
	const links = await Promise.all(holders.map((holder) => readLinks(larry, holder.cid)));
	const ids = new Map<string, string>();
	const missed: string[] = [];
	holders.forEach((holder, i) => {
		const discord = links[i]?.discord;
		if (discord && discord.inServer !== false) ids.set(holder.cid, discord.id);
		else missed.push(holder.name);
	});
	return { ids, missed };
}

const briefButtons = (briefUrl: string | null): LinkButton[] =>
	briefUrl ? [{ label: 'Open brief', url: briefUrl }] : [];

/**
 * Brings the posted messages in line with `messages`: edits the ones there are, posts any more,
 * and deletes any left over. `ping` lets the controllers a new message mentions be pinged, for
 * the first send only; edits never ping. `now` makes the edits at once, for a manager waiting on
 * them; otherwise they're queued. New messages are always sent at once, since their IDs are
 * needed. Returns the IDs of the post's messages, in order. If a first send fails partway, what
 * was sent is taken down, so sending again doesn't leave it twice.
 */
async function postMessages(
	larry: LarryBinding,
	messages: string[],
	opts: { postedIds: string[]; briefUrl: string | null; ping: boolean; now: boolean }
) {
	const ids: string[] = [];
	for (const [i, content] of messages.entries()) {
		const message = {
			channel: CHANNEL,
			content,
			buttons: i === 0 ? briefButtons(opts.briefUrl) : []
		};
		const messageId = opts.postedIds[i];
		if (messageId) {
			const edit = { ...message, messageId, allowedMentions: { parse: [] } };
			if (opts.now) await larry.editMessage(edit);
			else await larry.enqueueEdit(edit);
			ids.push(messageId);
		} else {
			try {
				const sent = await larry.send({
					...message,
					allowedMentions: opts.ping ? { users: mentionedUsers(content) } : { parse: [] }
				});
				ids.push(sent.messageId);
			} catch (error) {
				for (const messageId of ids.slice(opts.postedIds.length)) {
					await larry.enqueueDelete({ channel: CHANNEL, messageId }).catch(() => {});
				}
				throw error;
			}
		}
	}
	for (const messageId of opts.postedIds.slice(messages.length)) {
		if (opts.now) await larry.deleteMessage({ channel: CHANNEL, messageId });
		else await larry.enqueueDelete({ channel: CHANNEL, messageId });
	}
	return ids;
}

async function saveBriefing(db: Database, row: EventBriefing) {
	await db
		.insert(eventBriefingsTable)
		.values(row)
		.onConflictDoUpdate({ target: eventBriefingsTable.eventId, set: row });
}

type BriefingInput = {
	text: string;
	briefUrl: string | null;
	/** When and where controllers are briefed, or none. */
	session?: BriefingSession | null;
};

const sessionColumns = (session: BriefingInput['session']) => ({
	briefingTime: session?.time ?? null,
	briefingPlace: session?.place ?? null
});

/** The briefing's time and place as kept, or null when it has none. */
export const sessionOf = (briefing: EventBriefing | undefined): BriefingSession | null =>
	briefing?.briefingTime && briefing.briefingPlace
		? { time: briefing.briefingTime, place: briefing.briefingPlace }
		: null;

// The verbal brief comes before the event, so a later time is a mistyped one
const sessionTooLate = (event: Event, session: BriefingInput['session']) =>
	!!session && session.time > event.startTime;
const TOO_LATE = {
	ok: false as const,
	status: 400,
	message: "The verbal brief can't be after the event starts. Check its date and time."
};

const cleanText = (text: string) => text.replace(/\r\n?/g, '\n').trim();

export type SaveDraftResult = { ok: true } | { ok: false; status: number; message: string };

/**
 * Keeps a briefing's text and link without posting it, so the events team can work on it
 * before it goes out. Only before it's posted: after that, changes edit the post.
 */
export async function saveBriefingDraft(
	db: Database,
	eventId: string,
	input: BriefingInput
): Promise<SaveDraftResult> {
	const [event, briefing] = await Promise.all([
		db.query.eventsTable.findFirst({ where: eq(eventsTable.id, eventId) }),
		db.query.eventBriefingsTable.findFirst({ where: eq(eventBriefingsTable.eventId, eventId) })
	]);
	if (!event) return { ok: false, status: 404, message: 'Event not found.' };
	if (event.endTime <= new Date()) {
		return { ok: false, status: 400, message: 'This event has ended, so it takes no briefing.' };
	}
	if (sessionTooLate(event, input.session)) return TOO_LATE;
	if (isPosted(briefing)) {
		return {
			ok: false,
			status: 409,
			message: 'This briefing is already posted. Update it to change the post.'
		};
	}

	await saveBriefing(db, {
		eventId,
		text: cleanText(input.text),
		briefUrl: input.briefUrl,
		...sessionColumns(input.session),
		messageIds: [],
		sentAt: null,
		updatedAt: new Date()
	});
	logger.info(`Saved the briefing draft for event ${eventId}`);
	return { ok: true };
}

export type SendBriefingResult =
	| { ok: true; missed: string[] }
	| { ok: false; status: number; message: string };

/**
 * Posts an event's briefing in #controller-announcements, mentioning each rostered controller
 * next to their position and pinging them, or updates the post if it's already out. `missed`
 * names the rostered controllers who couldn't be mentioned, and are named instead.
 */
export async function sendBriefing(
	larry: LarryBinding | undefined,
	db: Database,
	catalogue: CmsPosition[],
	eventId: string,
	input: BriefingInput,
	origin: string
): Promise<SendBriefingResult> {
	if (!larry) return { ok: false, status: 503, message: "Discord isn't connected right now." };

	const { event, briefing, roster } = await fetchBriefingInputs(db, eventId);
	if (!event) return { ok: false, status: 404, message: 'Event not found.' };
	if (event.endTime <= new Date()) {
		return { ok: false, status: 400, message: 'This event has ended, so it takes no briefing.' };
	}

	if (sessionTooLate(event, input.session)) return TOO_LATE;

	const text = cleanText(input.text);
	const { ids, missed } = await readDiscordAccounts(larry, roster);
	const { briefingEvent, sections, fixed } = briefingDraft(event, roster, catalogue, origin, ids);
	const over = briefingLength(fixed, text, input.session) - DISCORD_LIMIT;
	if (over > 0) {
		return {
			ok: false,
			status: 400,
			message: `The briefing is ${over} characters too long for one Discord message. Shorten it and send again.`
		};
	}

	const posted = isPosted(briefing);
	let messageIds: string[];
	try {
		const post = { ...briefingEvent, session: input.session };
		messageIds = await postMessages(larry, composeBriefing(post, text, sections), {
			postedIds: briefing?.messageIds ?? [],
			briefUrl: input.briefUrl,
			ping: !posted,
			now: true
		});
	} catch (error) {
		logger.error(`Couldn't post the briefing for event ${eventId}`, error);
		return {
			ok: false,
			status: 502,
			message: `Discord didn't take the briefing: ${errorMessage(error)}`
		};
	}

	const now = new Date();
	await saveBriefing(db, {
		eventId,
		text,
		briefUrl: input.briefUrl,
		...sessionColumns(input.session),
		messageIds,
		sentAt: briefing?.sentAt ?? now,
		updatedAt: now
	});
	logger.info(`${posted ? 'Updated' : 'Posted'} the briefing for event ${eventId}`);
	return { ok: true, missed };
}

/**
 * After a roster or event change: edits a posted briefing to match. Edits ping nobody, so
 * controllers added later are mentioned quietly. Does nothing for a draft or when no briefing is
 * out, and never throws, so it can't fail the change that called it.
 */
export async function refreshBriefing(
	larry: LarryBinding | undefined,
	db: Database,
	catalogue: () => Promise<CmsPosition[]>,
	eventId: string,
	origin: string
) {
	try {
		const { event, briefing, roster } = await fetchBriefingInputs(db, eventId);
		if (!event || !briefing || !isPosted(briefing)) return;
		// Once the event is over, its post stays as it was
		if (event.endTime <= new Date()) return;
		if (!larry) {
			logger.warn(`LARRY binding is not set; the briefing for event ${eventId} is out of date`);
			return;
		}

		const { ids } = await readDiscordAccounts(larry, roster);
		const { briefingEvent, sections } = briefingDraft(
			event,
			roster,
			await catalogue(),
			origin,
			ids
		);
		const messages = composeBriefing(
			{ ...briefingEvent, session: sessionOf(briefing) },
			briefing.text,
			sections
		);
		if (messages[0].length > DISCORD_LIMIT) {
			logger.warn(`The briefing for event ${eventId} no longer fits a message; not edited`);
			return;
		}

		const messageIds = await postMessages(larry, messages, {
			postedIds: briefing.messageIds,
			briefUrl: briefing.briefUrl,
			ping: false,
			now: false
		});
		await db
			.update(eventBriefingsTable)
			.set({ messageIds, updatedAt: new Date() })
			.where(eq(eventBriefingsTable.eventId, eventId));
	} catch (error) {
		logger.error(`Couldn't update the briefing for event ${eventId}`, error);
	}
}

/** An event is being deleted: forgets its briefing, posted or draft. The post stays in Discord. */
export async function clearBriefing(db: Database, eventId: string) {
	await db.delete(eventBriefingsTable).where(eq(eventBriefingsTable.eventId, eventId));
}
