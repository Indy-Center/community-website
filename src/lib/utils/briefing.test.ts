import { describe, expect, it } from 'vitest';
import { cmsPosition } from '$lib/testing/bookings';
import {
	briefingLength,
	composeBriefing,
	DISCORD_LIMIT,
	escapeMentions,
	fixedLength,
	mentionedUsers,
	rosterSections
} from './briefing';

// Every position, name and Discord ID here is made up
const zid = { id: 'ZID', name: 'Indianapolis ARTCC', parent: null };
const crw = { id: 'CRW', name: 'Charleston ATCT', parent: null };
const sdf = { id: 'SDF', name: 'Louisville ATCT/TRACON', parent: null };
const catalogue = [
	cmsPosition('CRW_GND', { id: 'crw-gnd', shortName: 'GC', facility: crw }),
	cmsPosition('CRW_TWR', { id: 'crw-twr', shortName: 'LC', facility: crw }),
	cmsPosition('CRW_APP', { id: 'crw-app', shortName: 'SR', facility: crw }),
	cmsPosition('IND_87_CTR', { id: 'ind-87', shortName: 'APE87', facility: zid }),
	cmsPosition('IND_24_CTR', { id: 'ind-24', shortName: 'PKB24', facility: zid }),
	cmsPosition('SDF_DEL', { id: 'sdf-del', shortName: null, facility: sdf }),
	cmsPosition('SDF_N_GND', { id: 'sdf-gnd', shortName: 'SDF GCE', facility: sdf })
];

// A holder the post names, and one it mentions by their Discord account
const named = (name: string) => ({ name, discordId: null });
const linked = (name: string, discordId: string) => ({ name, discordId });

const event = {
	name: 'Example Fly-In',
	startTime: new Date('2026-12-05T23:00:00Z'),
	url: 'https://flyindycenter.com/events/event-1'
};

describe('rosterSections', () => {
	it('lists the center first, then facilities alphabetically, top position down', () => {
		const sections = rosterSections(
			[
				{ positionId: 'sdf-del', holder: null },
				{ positionId: 'crw-gnd', holder: null },
				{ positionId: 'crw-twr', holder: null },
				{ positionId: 'ind-87', holder: null },
				{ positionId: 'crw-app', holder: named('Wiley Sample') },
				{ positionId: 'ind-24', holder: named('Stephen Example') }
			],
			catalogue
		);

		expect(sections).toEqual([
			'## __ZID__\nPKB24 - Stephen Example\nAPE87 - Vacant',
			'## __CRW__\nSR - Wiley Sample\nLC - Vacant\nGC - Vacant',
			// No short name: the callsign, less the facility
			'## __SDF__\nDEL - Vacant'
		]);
	});

	it("leaves the facility's ID off its positions' names", () => {
		expect(
			rosterSections(
				[
					{ positionId: 'sdf-gnd', holder: null },
					{ positionId: 'ind-24', holder: null }
				],
				catalogue
			)
		).toEqual(['## __ZID__\nPKB24 - Vacant', '## __SDF__\nGCE - Vacant']);
	});

	it('mentions a controller with a Discord account, and names one without', () => {
		const [section] = rosterSections(
			[
				{ positionId: 'crw-app', holder: linked('Wiley Sample', '100000000000000001') },
				{ positionId: 'crw-twr', holder: named('Jordan Sample') }
			],
			catalogue
		);
		expect(section).toBe('## __CRW__\nSR - <@100000000000000001>\nLC - Jordan Sample');
	});

	it("counts a controller whose account isn't read yet at the longer of name and mention", () => {
		const line = (name: string) =>
			rosterSections([{ positionId: 'crw-twr', holder: { name } }], catalogue)[0].split('\n')[1];

		expect(line('Al')).toHaveLength('LC - '.length + '<@>'.length + 20);
		expect(line('A very long preferred name indeed')).toBe(
			'LC - A very long preferred name indeed'
		);
	});

	it("puts positions the catalogue doesn't know last, by their ID", () => {
		expect(
			rosterSections(
				[
					{ positionId: 'gone', holder: named('Jordan Sample') },
					{ positionId: 'crw-twr', holder: null }
				],
				catalogue
			)
		).toEqual(['## __CRW__\nLC - Vacant', '## __Other__\ngone - Jordan Sample']);
	});

	it("never lets a member's name ping anyone", () => {
		const [section] = rosterSections(
			[{ positionId: 'crw-twr', holder: named('@everyone <@1>') }],
			catalogue
		);
		expect(section).not.toContain('@everyone');
		expect(mentionedUsers(section)).toEqual([]);
	});
});

describe('mentionedUsers', () => {
	it('gives each mentioned controller once', () => {
		const [section] = rosterSections(
			[
				{ positionId: 'crw-app', holder: linked('Wiley Sample', '1') },
				{ positionId: 'crw-twr', holder: linked('Wiley Sample', '1') },
				{ positionId: 'crw-gnd', holder: linked('Jordan Sample', '2') }
			],
			catalogue
		);
		expect(mentionedUsers(section)).toEqual(['1', '2']);
	});
});

describe('escapeMentions', () => {
	it('breaks mass, user and role mentions, and keeps the rest', () => {
		const escaped = escapeMentions('Hi @everyone and @here, ask <@123> or <@&456>. a@b.com');

		expect(escaped).not.toMatch(/@everyone|@here|<@/);
		expect(escaped.replace(/​/g, '')).toBe(
			'Hi @everyone and @here, ask <@123> or <@&456>. a@b.com'
		);
	});

	it("uses Discord's line endings", () => {
		expect(escapeMentions('one\r\ntwo')).toBe('one\ntwo');
	});
});

describe('composeBriefing', () => {
	const sections = rosterSections(
		[
			{ positionId: 'ind-24', holder: linked('Stephen Example', '42') },
			{ positionId: 'crw-twr', holder: null }
		],
		catalogue
	);

	it('links the event and gives its start, then the briefing and the roster', () => {
		expect(composeBriefing(event, 'Expect heavy arrivals.', sections)).toEqual([
			[
				'# [Example Fly-In](<https://flyindycenter.com/events/event-1>)',
				'Event starts at <t:1796511600:f> (<t:1796511600:R>)',
				'',
				'Expect heavy arrivals.',
				'',
				'## __ZID__',
				'PKB24 - <@42>',
				'## __CRW__',
				'LC - Vacant'
			].join('\n')
		]);
	});

	it('says when and where controllers are briefed, under the start, pinging nobody', () => {
		const session = { time: new Date('2026-12-05T22:30:00Z'), place: 'TeamSpeak @everyone' };
		const [post] = composeBriefing({ ...event, session }, 'Hello.', sections);

		expect(post.split('\n').slice(1, 3)).toEqual([
			'Event starts at <t:1796511600:f> (<t:1796511600:R>)',
			`Verbal Brief at <t:1796509800:f> (<t:1796509800:R>): ${escapeMentions('TeamSpeak @everyone')}`
		]);
		expect(post).not.toContain('@everyone');
		expect(post).toHaveLength(briefingLength(fixedLength(event, sections), 'Hello.', session));
	});

	it('counts exactly what is posted', () => {
		const fixed = fixedLength(event, sections);
		const text = 'Line one\r\nLine two @here';
		const [posted] = composeBriefing(event, text, sections);

		expect(briefingLength(fixed, text)).toBe(posted.length);
		expect(briefingLength(fixed, '   ')).toBe(fixed);
	});

	it('moves the roster to messages of its own once it no longer fits', () => {
		const text = 'x'.repeat(DISCORD_LIMIT - 150);
		const messages = composeBriefing(event, text, sections);

		expect(messages).toHaveLength(2);
		expect(messages[0].endsWith(text)).toBe(true);
		expect(messages[1]).toBe(sections.join('\n'));
		messages.forEach((message) => expect(message.length).toBeLessThanOrEqual(DISCORD_LIMIT));
	});

	it('splits a roster too long for one message between facilities, and by line within one', () => {
		const long = Array.from({ length: 150 }, (_, i) => `POS${i} - Somebody Example`);
		const big = [`## __ZID__\n${long.join('\n')}`, '## __CRW__\nLC - Vacant'];
		const messages = composeBriefing(event, 'Brief.', big);

		expect(messages.length).toBeGreaterThan(2);
		messages.forEach((message) => expect(message.length).toBeLessThanOrEqual(DISCORD_LIMIT));
		expect(messages.slice(1).join('\n')).toBe(big.join('\n'));
	});
});

describe('a roster with shifts', () => {
	const at = (hour: number) => new Date(Date.UTC(2026, 11, 5, hour));
	const shift = (from: number, to: number) => ({ start: at(from), end: at(to) });
	const starts = { name: 'Long Event', startTime: at(0), url: 'https://site.example.test/e' };

	it('is listed shift by shift, whole-event positions first', () => {
		const sections = rosterSections(
			[
				{ positionId: 'x', holder: { name: 'Late', discordId: null }, shift: shift(4, 8) },
				{ positionId: 'x', holder: { name: 'Early', discordId: '123' }, shift: shift(0, 4) },
				{ positionId: 'y', holder: null }
			],
			[]
		);

		expect(sections).toEqual([
			'# Whole event\n## __Other__\ny - Vacant',
			`# <t:${+at(0) / 1000}:f> – <t:${+at(4) / 1000}:t>\n## __Other__\nx - <@123>`,
			`# <t:${+at(4) / 1000}:f> – <t:${+at(8) / 1000}:t>\n## __Other__\nx - Late`
		]);
	});

	it('goes after the briefing, however short, and takes nothing from its length', () => {
		const sections = ['# One\nx - Vacant', '# Two\nx - Vacant'];
		const event = { ...starts, rosterApart: true };

		const messages = composeBriefing(event, 'Hello.', sections);
		expect(messages).toHaveLength(2);
		expect(messages[0]).toHaveLength(briefingLength(fixedLength(event, sections), 'Hello.'));
		expect(messages[1]).toBe(sections.join('\n'));
	});
});
