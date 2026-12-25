import { parseCallsign } from '@indy-center/centerline-svelte';
import { FACILITY_ID } from '$lib/config';
import type { CmsPosition } from '$lib/types/bookings';
import type { ShiftTimes } from '$lib/utils/shifts';

// An event briefing as Larry posts it in Discord: the event's name and start, the manager's
// briefing, then the roster, facility by facility, each controller mentioned next to their
// position. It must fit one Discord message when sent; the roster moves to messages of its own if
// it later outgrows that. A roster with shifts is always in messages of its own, shift by shift.

/** Discord's limit on a message's content. */
export const DISCORD_LIMIT = 2000;

// `<@id>`: Discord IDs run to 20 digits. The event page counts the post before anyone's Discord
// account is read, so it keeps room for the longest mention a controller could get.
const MENTION_PLACEHOLDER = `<@${'0'.repeat(20)}>`;

// Positions in a facility, from the top down; any other type after these
const TYPE_ORDER = ['CTR', 'APP', 'DEP', 'TWR', 'GND', 'DEL', 'RMP'];

/**
 * Who holds a position: their name as the site shows it, and the Discord account the post
 * mentions. `discordId` is null when they have none in the server, so the post names them, and
 * undefined when it hasn't been read, so the post is measured for whichever is longer.
 */
export type RosterHolder = { name: string; discordId?: string | null };

/** One position on the roster, on one shift if it has them, and who holds it, if anyone. */
export type RosterEntry = {
	positionId: string;
	holder: RosterHolder | null;
	shift?: ShiftTimes | null;
};

/** What the post says about the event itself. */
export type BriefingEvent = {
	name: string;
	startTime: Date;
	url: string;
	/** When and where controllers are briefed, if the events team set it. */
	session?: BriefingSession | null;
	/** Whether the roster is posted in messages after the briefing, as one with shifts is. */
	rosterApart?: boolean;
};

/** The verbal brief itself, held before the event: when, and where. */
export type BriefingSession = { time: Date; place: string };

/**
 * Text a member typed, made safe to post: mass and user/role mentions are broken with a
 * zero-width space so they show but never ping. Line endings are made Discord's, so what a
 * browser counts and what is posted are the same length.
 */
export function escapeMentions(text: string) {
	return text
		.replace(/\r\n?/g, '\n')
		.replace(/@(everyone|here)/g, '@​$1')
		.replace(/<@/g, '<​@');
}

/** The briefing a manager typed, as it is posted. */
export const cleanBriefing = (text: string) => escapeMentions(text).trim();

/** The user IDs a message mentions: the roster's controllers, since typed mentions are broken. */
export const mentionedUsers = (content: string) => [
	...new Set([...content.matchAll(/<@(\d+)>/g)].map(([, id]) => id))
];

const typeRank = (callsign: string) => {
	const rank = TYPE_ORDER.indexOf(parseCallsign(callsign)?.type ?? '');
	return rank === -1 ? TYPE_ORDER.length : rank;
};

// The section already says the facility, so "SDF DR1" is listed as "DR1" under SDF
const withoutFacility = (label: string, facility: string) =>
	label.replace(new RegExp(`^${facility}[\\s_-]+(?=\\S)`, 'i'), '');

function holderLabel(holder: RosterHolder) {
	const name = escapeMentions(holder.name);
	if (holder.discordId) return `<@${holder.discordId}>`;
	if (holder.discordId === null) return name;
	// Not read yet: as long as the longer of the two, so the count never runs short
	return name.length >= MENTION_PLACEHOLDER.length ? name : MENTION_PLACEHOLDER;
}

const unix = (time: Date) => Math.floor(time.getTime() / 1000);

/**
 * The roster as the post lists it. With shifts, one section per shift, in order, after any
 * positions held for the whole event; each lists its facilities as `facilitySections` does.
 */
export function rosterSections(entries: RosterEntry[], catalogue: CmsPosition[]): string[] {
	if (!entries.some(({ shift }) => shift)) return facilitySections(entries, catalogue);

	const shifts = new Map<string, { shift: ShiftTimes | null; entries: RosterEntry[] }>();
	for (const entry of entries) {
		const { shift = null } = entry;
		const key = shift ? `${unix(shift.start)}-${unix(shift.end)}` : '';
		const group = shifts.get(key) ?? { shift, entries: [] };
		group.entries.push(entry);
		shifts.set(key, group);
	}
	const at = (time: Date | undefined) => time?.getTime() ?? 0;
	return [...shifts.values()]
		.sort((a, b) => at(a.shift?.start) - at(b.shift?.start) || at(a.shift?.end) - at(b.shift?.end))
		.map(({ shift, entries }) =>
			[
				shift ? `# <t:${unix(shift.start)}:f> – <t:${unix(shift.end)}:t>` : '# Whole event',
				...facilitySections(entries, catalogue)
			].join('\n')
		);
}

/**
 * Positions as the post lists them: one section per facility, the center first and then the
 * rest alphabetically, each position on its own line by its short name, less the facility's ID.
 * Positions the catalogue doesn't know go last, under "Other", by their ID.
 */
function facilitySections(entries: RosterEntry[], catalogue: CmsPosition[]): string[] {
	const OTHER = 'Other';
	const facilities = new Map<string, { callsign: string; line: string }[]>();

	for (const { positionId, holder } of entries) {
		const position = catalogue.find((p) => p.id === positionId);
		const facility = position?.facility.id ?? OTHER;
		const label = position
			? withoutFacility(position.shortName ?? position.callsign, facility)
			: positionId;
		const line = `${escapeMentions(label)} - ${holder ? holderLabel(holder) : 'Vacant'}`;
		const lines = facilities.get(facility) ?? [];
		lines.push({ callsign: position?.callsign ?? positionId, line });
		facilities.set(facility, lines);
	}

	const facilityRank = (id: string) => (id === FACILITY_ID ? 0 : id === OTHER ? 2 : 1);
	return [...facilities]
		.sort(([a], [b]) => facilityRank(a) - facilityRank(b) || a.localeCompare(b))
		.map(([facility, lines]) => {
			const sorted = lines
				.sort(
					(a, b) =>
						typeRank(a.callsign) - typeRank(b.callsign) || a.callsign.localeCompare(b.callsign)
				)
				.map(({ line }) => line);
			return [`## __${facility}__`, ...sorted].join('\n');
		});
}

// Discord shows each reader this in their own time, with how long until then
function discordTime(time: Date) {
	return `<t:${unix(time)}:f> (<t:${unix(time)}:R>)`;
}

const sessionLine = ({ time, place }: BriefingSession) =>
	`Verbal Brief at ${discordTime(time)}: ${escapeMentions(place).trim()}`;

function header(event: BriefingEvent) {
	// Brackets would end the link's text early
	const name = escapeMentions(event.name).replace(/[[\]]/g, '\\$&');
	const lines = [`# [${name}](<${event.url}>)`, `Event starts at ${discordTime(event.startTime)}`];
	if (event.session) lines.push(sessionLine(event.session));
	return lines.join('\n');
}

const join = (parts: string[]) => parts.filter(Boolean).join('\n\n');

/** How long the post is before the manager types anything. */
export const fixedLength = (event: BriefingEvent, sections: string[]) =>
	join([header(event), event.rosterApart ? '' : sections.join('\n')]).length;

/**
 * How long the post is with this briefing, and the time and place it gives if any. `fixed` is
 * without either. The browser's counter and the server both use it.
 */
export function briefingLength(fixed: number, text: string, session?: BriefingSession | null) {
	const cleaned = cleanBriefing(text);
	return (
		fixed + (cleaned ? cleaned.length + 2 : 0) + (session ? sessionLine(session).length + 1 : 0)
	);
}

// Lines packed into messages that each fit Discord's limit
function pack(lines: string[]) {
	const messages: string[] = [];
	let current = '';
	for (const line of lines) {
		const next = current ? `${current}\n${line}` : line;
		if (next.length <= DISCORD_LIMIT || !current) {
			current = next;
		} else {
			messages.push(current);
			current = line;
		}
	}
	if (current) messages.push(current);
	return messages;
}

/**
 * The post's messages: one, or when the roster is apart or no longer fits beside it, the briefing
 * and then the roster in as many messages as it needs. `text` is the briefing as the manager typed it.
 */
export function composeBriefing(event: BriefingEvent, text: string, sections: string[]): string[] {
	const top = header(event);
	const briefing = cleanBriefing(text);
	const whole = join([top, briefing, sections.join('\n')]);
	if (!event.rosterApart && whole.length <= DISCORD_LIMIT) return [whole];

	// Whole sections where they fit, so a facility only splits when it alone is too long
	const rosterMessages: string[] = [];
	for (const section of sections) {
		const last = rosterMessages.at(-1);
		if (last !== undefined && `${last}\n${section}`.length <= DISCORD_LIMIT) {
			rosterMessages[rosterMessages.length - 1] = `${last}\n${section}`;
		} else {
			rosterMessages.push(...pack(section.split('\n')));
		}
	}
	return [join([top, briefing]), ...rosterMessages];
}
