import { describe, expect, it } from 'vitest';
import type { BookingMember } from '$lib/types/bookings';
import {
	endorsementChanges,
	hasChanges,
	holdsSimpleLocal,
	holdsT2,
	rosterChanges,
	toBookingMembers,
	type RosterController
} from './bookingRoster';

// Every CID here is made up; the repository is public.
const controller = (row: Partial<RosterController> & { cid: string }): RosterController => ({
	rating: 'S2',
	roles: [],
	certification: null,
	endorsements: [],
	...row
});

const member = (row: Partial<BookingMember> & { cid: number }): BookingMember => ({
	rating: 3,
	role: 'member',
	isHome: true,
	isMentor: false,
	...row
});

describe('toBookingMembers', () => {
	it('sends home and visiting controllers alike, flagging visitors with isHome false', () => {
		const { members } = toBookingMembers(
			[controller({ cid: '1000001' }), controller({ cid: '1000002', rating: 'C1' })],
			new Set(['1000001'])
		);

		expect(members).toEqual([
			{ cid: 1000001, rating: 3, role: 'member', isHome: true, isMentor: false },
			{ cid: 1000002, rating: 5, role: 'member', isHome: false, isMentor: false }
		]);
	});

	it('marks ATM, DATM, TA, INS and MTR as mentors, and everyone a member', () => {
		const { members } = toBookingMembers(
			[
				controller({ cid: '1000001', roles: ['INS'] }),
				controller({ cid: '1000002', roles: ['MTR', 'EC'] }),
				controller({ cid: '1000003', roles: ['ATM'] }),
				controller({ cid: '1000004', roles: ['DATM'] }),
				controller({ cid: '1000005', roles: ['TA'] }),
				controller({ cid: '1000006', roles: ['EC', 'WM'] })
			],
			new Set(['1000001', '1000002', '1000003', '1000004', '1000005', '1000006'])
		);

		expect(members.map((m) => [m.cid, m.isMentor, m.role])).toEqual([
			[1000001, true, 'member'],
			[1000002, true, 'member'],
			[1000003, true, 'member'],
			[1000004, true, 'member'],
			[1000005, true, 'member'],
			[1000006, false, 'member']
		]);
	});

	it('leaves out a controller whose rating has no VATSIM number of 1 or more', () => {
		const { members, skipped } = toBookingMembers(
			[
				controller({ cid: '1000001', rating: 'SUS' }),
				controller({ cid: '1000002', rating: '??' }),
				controller({ cid: '1000003', rating: 'OBS' })
			],
			new Set()
		);

		expect(members.map((m) => [m.cid, m.rating])).toEqual([[1000003, 1]]);
		expect(skipped).toEqual(['1000001', '1000002']);
	});
});

describe('rosterChanges', () => {
	it('finds nothing when the booking system already matches', () => {
		const roster = [member({ cid: 1 }), member({ cid: 2, isHome: false })];
		expect(hasChanges(rosterChanges(roster, [...roster].reverse()))).toBe(false);
	});

	it('finds added, changed and removed members', () => {
		const changes = rosterChanges(
			[member({ cid: 1 }), member({ cid: 2 }), member({ cid: 3 })],
			[member({ cid: 1 }), member({ cid: 2, isMentor: true }), member({ cid: 4 })]
		);

		expect(changes).toEqual({ added: [4], changed: [2], removed: [3] });
		expect(hasChanges(changes)).toBe(true);
	});

	it('counts a manager the booking system holds as a change, since nobody manages it there', () => {
		const changes = rosterChanges([member({ cid: 1, role: 'manager' })], [member({ cid: 1 })]);
		expect(changes.changed).toEqual([1]);
	});
});

describe('endorsementChanges', () => {
	const t2 = (cid: string) => controller({ cid, endorsements: ['T2-CTR'] });
	const t2Changes = (controllers: RosterController[], granted: { id: string; cid: number }[]) =>
		endorsementChanges(controllers, granted, holdsT2);

	it('grants a new holder, visitor or home', () => {
		expect(t2Changes([t2('1000001'), controller({ cid: '1000002' })], [])).toEqual({
			grant: [1000001],
			revoke: []
		});
	});

	it('leaves an already-granted holder alone', () => {
		expect(t2Changes([t2('1000001')], [{ id: 'e1', cid: 1000001 }])).toEqual({
			grant: [],
			revoke: []
		});
	});

	it('revokes from someone who lost the credential, or left the roster', () => {
		const { grant, revoke } = t2Changes(
			[controller({ cid: '1000001' })],
			[
				{ id: 'e1', cid: 1000001 },
				{ id: 'e2', cid: 1000009 }
			]
		);

		expect(grant).toEqual([]);
		expect(revoke.map((e) => e.id)).toEqual(['e1', 'e2']);
	});

	it('keeps one endorsement per holder and revokes duplicates', () => {
		const { revoke } = t2Changes(
			[t2('1000001')],
			[
				{ id: 'e1', cid: 1000001 },
				{ id: 'e2', cid: 1000001 }
			]
		);
		expect(revoke.map((e) => e.id)).toEqual(['e2']);
	});
});

describe('holdsSimpleLocal', () => {
	it('picks controllers whose roster endorsements include S-LC', () => {
		expect(holdsSimpleLocal(controller({ cid: '1', endorsements: ['S-LC'] }))).toBe(true);
		expect(
			holdsSimpleLocal(controller({ cid: '2', certification: 'S-GC', endorsements: ['S-LC'] }))
		).toBe(true);
	});

	it('leaves out higher certifications without S-LC, and everyone else', () => {
		expect(holdsSimpleLocal(controller({ cid: '5', certification: 'A-LC' }))).toBe(false);
		expect(holdsSimpleLocal(controller({ cid: '6', certification: 'T-RC' }))).toBe(false);
		expect(holdsSimpleLocal(controller({ cid: '1', certification: 'A-GC' }))).toBe(false);
		expect(holdsSimpleLocal(controller({ cid: '2', certification: 'S-GC' }))).toBe(false);
		expect(holdsSimpleLocal(controller({ cid: '3', endorsements: ['T2-CTR'] }))).toBe(false);
		expect(holdsSimpleLocal(controller({ cid: '4' }))).toBe(false);
	});
});
