import { describe, expect, it } from 'vitest';
import {
	MAX_SHIFTS,
	moveOrder,
	eventShifts,
	shiftNames,
	hoursOverlap,
	planShifts,
	shiftLabel,
	shiftMove,
	shiftsProblem,
	splitEvent,
	type Slot
} from './shifts';

const at = (day: number, hour: number, minute = 0) =>
	new Date(Date.UTC(2026, 11, day, hour, minute));
const event = { startTime: at(1, 0), endTime: at(3, 0) };
const shift = (day: number, from: number, to: number) => ({
	start: at(day, from),
	end: at(day, to)
});
const slot = (id: string | null, times?: { start: Date; end: Date }): Slot => ({
	position: 'pos',
	shiftId: id,
	shiftStart: times?.start ?? null,
	shiftEnd: times?.end ?? null
});

describe('splitEvent', () => {
	it('cuts the event into equal shifts, the last one shorter', () => {
		const shifts = splitEvent({ startTime: at(1, 0), endTime: at(1, 10) }, 4);
		expect(shifts).toEqual([shift(1, 0, 4), shift(1, 4, 8), shift(1, 8, 10)]);
		expect(shiftsProblem(event, splitEvent(event, 4))).toBeNull();
	});

	it('makes none of a length that is no length', () => {
		expect(splitEvent(event, 0)).toEqual([]);
		expect(splitEvent(event, NaN)).toEqual([]);
	});
});

it("lists an event's shifts in order, once each, leaving out whole-event positions", () => {
	const slots = [
		slot('c', shift(1, 4, 8)),
		slot(null),
		slot('b', shift(1, 0, 6)),
		slot('a', shift(1, 0, 4)),
		slot('d', shift(1, 4, 8))
	];
	expect(eventShifts(slots)).toEqual([shift(1, 0, 4), shift(1, 0, 6), shift(1, 4, 8)]);
});

it('names a shift by its start, or its hours where two start together', () => {
	expect(shiftNames([shift(1, 0, 4), shift(1, 4, 8)])).toEqual(['0000z', '0400z']);
	expect(shiftNames([shift(1, 0, 4), shift(1, 0, 6), shift(1, 6, 8)])).toEqual([
		'0000z–0400z',
		'0000z–0600z',
		'0600z'
	]);
});

describe('moveOrder', () => {
	const move = (from: [number, number], to: [number, number], positionId = 'a') => ({
		positionId,
		from: shift(1, ...from),
		to: shift(1, ...to)
	});
	const first = move([0, 4], [2, 6]);
	const second = move([4, 8], [6, 10]);

	it('moves later shifts first when they move later, and earlier ones first when earlier', () => {
		expect(moveOrder([first, second])).toEqual([second, first]);
		const back = [first, second].map(({ from, to }) => ({ positionId: 'a', from: to, to: from }));
		expect(moveOrder([back[1], back[0]])).toEqual([back[0], back[1]]);
	});

	it('takes each position on its own, and still moves shifts that swap', () => {
		const other = move([4, 8], [0, 4], 'b');
		expect(moveOrder([first, other])).toEqual([first, other]);
		const swap = [move([0, 4], [4, 8]), move([4, 8], [0, 4])];
		expect(moveOrder(swap)).toEqual(swap);
	});
});

it('labels a shift by the day of the event and Zulu', () => {
	expect(shiftLabel(event, shift(2, 4, 8))).toBe('Day 2 0400z–0800z');
	expect(shiftLabel({ startTime: at(1, 23, 59) }, shift(2, 0, 4))).toBe('Day 2 0000z–0400z');
});

it('counts back-to-back hours as not overlapping', () => {
	const hours = (from: number, to: number) => ({ startTime: at(1, from), endTime: at(1, to) });
	expect(hoursOverlap(hours(0, 4), hours(4, 8))).toBe(false);
	expect(hoursOverlap(hours(0, 5), hours(4, 8))).toBe(true);
});

describe('shiftsProblem', () => {
	it.each([
		['ending before it starts', [shift(1, 4, 0)], /ends before it starts/],
		['outside the event', [shift(3, 0, 4)], /outside the event/],
		['overlapping, whatever their order', [shift(1, 4, 8), shift(1, 0, 5)], /overlaps/],
		['too long to book', [shift(1, 0, 14)], /at most 13 hours/],
		['too many', Array(MAX_SHIFTS + 1).fill(shift(1, 0, 1)), /at most/]
	])('refuses shifts %s', (_, shifts, problem) => {
		expect(shiftsProblem(event, shifts)).toMatch(problem);
	});

	it('takes gaps, and none at all', () => {
		expect(shiftsProblem(event, [shift(1, 0, 4), shift(1, 12, 16)])).toBeNull();
		expect(shiftsProblem(event, [])).toBeNull();
	});
});

it('moves shifts with an event moved whole, and not when its length changes', () => {
	const hours = (from: Date, to: Date) => ({ startTime: from, endTime: to });
	expect(shiftMove(event, hours(at(1, 2), at(3, 2)))).toBe(2 * 3600000);
	expect(shiftMove(event, hours(at(1, 0), at(3, 2)))).toBe(0);
	expect(shiftMove(event, event)).toBe(0);
});

describe('planShifts', () => {
	const a = slot('a', shift(1, 0, 4));
	const b = slot('b', shift(1, 4, 8));
	const whole = slot(null);

	it('replaces the whole-event slot with shifts, and back', () => {
		const split = planShifts([whole], [shift(1, 0, 4)]);
		expect(split).toEqual({ add: [shift(1, 0, 4)], move: [], remove: [whole], addWhole: false });
		expect(planShifts([a, b], [])).toEqual({ add: [], move: [], remove: [a, b], addWhole: true });
		expect(planShifts([whole], [])).toEqual({ add: [], move: [], remove: [], addWhole: false });
	});

	it('keeps shifts by ID or by the same times, moves, adds and removes the rest', () => {
		const plan = planShifts(
			[a, b],
			[{ id: 'a', ...shift(1, 0, 3) }, shift(1, 4, 8), shift(1, 8, 12)]
		);
		expect(plan).toEqual({
			add: [shift(1, 8, 12)],
			move: [{ slot: a, ...shift(1, 0, 3) }],
			remove: [],
			addWhole: false
		});
		expect(planShifts([a, b], [shift(1, 4, 8)]).remove).toEqual([a]);
	});
});
