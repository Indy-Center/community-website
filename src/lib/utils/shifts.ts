import { MAX_BOOKING_HOURS } from '$lib/config/bookings';

// A position on an event's roster can be split into shifts, each a slot of its own with its own
// controller. A slot with no shift is the position for the whole event.

const HOUR = 3600000;

/** The most shifts one position can have. */
export const MAX_SHIFTS = 40;

export type Hours = { startTime: Date; endTime: Date };

/** The columns that say which roster slot a row is, and when it runs. */
export type Slot = {
	position: string;
	shiftId: string | null;
	shiftStart: Date | null;
	shiftEnd: Date | null;
};

export type ShiftTimes = { start: Date; end: Date };

/** A slot's shift, or null when it covers the whole event. */
export const shiftOf = (slot: Omit<Slot, 'position'>): (ShiftTimes & { id: string }) | null =>
	slot.shiftId && slot.shiftStart && slot.shiftEnd
		? { id: slot.shiftId, start: slot.shiftStart, end: slot.shiftEnd }
		: null;

/** When a slot runs: its shift's hours, or the whole event's. */
export function slotHours(slot: Omit<Slot, 'position'>, event: Hours): Hours {
	const shift = shiftOf(slot);
	return shift
		? { startTime: shift.start, endTime: shift.end }
		: { startTime: event.startTime, endTime: event.endTime };
}

/** Whether two spans overlap. Back-to-back ones don't. */
export const hoursOverlap = (a: Hours, b: Hours) =>
	a.startTime < b.endTime && a.endTime > b.startTime;

const utcDay = (date: Date) => Math.floor(date.getTime() / (24 * HOUR));

/** Which day of the event a time falls on, in UTC, counting from 1. */
export const eventDay = (event: Pick<Hours, 'startTime'>, time: Date) =>
	utcDay(time) - utcDay(event.startTime) + 1;

const zulu = (date: Date) => `${date.toISOString().slice(11, 16).replace(':', '')}z`;

/**
 * What each of an event's shifts is called where one is picked: its start, such as "0400z", or its
 * hours where another starts at the same time.
 */
export const shiftNames = (shifts: ShiftTimes[]) =>
	shifts.map((shift) =>
		shifts.filter(({ start }) => +start === +shift.start).length > 1
			? zuluHours(shift)
			: zulu(shift.start)
	);

/** A shift's hours in Zulu, such as "0000z–0400z". */
export const zuluHours = ({ start, end }: ShiftTimes) => `${zulu(start)}–${zulu(end)}`;

/** A shift in plain text, such as "Day 1 0000z–0400z". Pages show times with Centerline's Time. */
export const shiftLabel = (event: Pick<Hours, 'startTime'>, { start, end }: ShiftTimes) =>
	`Day ${eventDay(event, start)} ${zuluHours({ start, end })}`;

/**
 * The shifts an event's roster has, in order: each span of hours once, however many positions share
 * it.
 */
export function eventShifts(slots: Omit<Slot, 'position'>[]): ShiftTimes[] {
	const spans = new Map<string, ShiftTimes>();
	for (const slot of slots) {
		const shift = shiftOf(slot);
		if (shift) spans.set(spanKey(shift), { start: shift.start, end: shift.end });
	}
	return [...spans.values()].sort(
		(a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime()
	);
}

/** A span of hours as a string, to tell whether two shifts run at the same times. */
export const spanKey = ({ start, end }: ShiftTimes) => `${start.getTime()}-${end.getTime()}`;

/** The event cut into shifts of `hours` from its start; the last may be shorter. */
export function splitEvent({ startTime, endTime }: Hours, hours: number): ShiftTimes[] {
	const shifts: ShiftTimes[] = [];
	if (!(hours > 0)) return shifts;
	for (let at = startTime.getTime(); at < endTime.getTime(); at += hours * HOUR) {
		shifts.push({
			start: new Date(at),
			end: new Date(Math.min(at + hours * HOUR, endTime.getTime()))
		});
	}
	return shifts;
}

/** What's wrong with one position's shifts, in words, or null when they can be saved. */
export function shiftsProblem(event: Hours, shifts: ShiftTimes[]): string | null {
	if (shifts.length > MAX_SHIFTS) return `Use at most ${MAX_SHIFTS} shifts for a position.`;
	const sorted = [...shifts].sort((a, b) => a.start.getTime() - b.start.getTime());
	for (const [i, shift] of sorted.entries()) {
		const label = shiftLabel(event, shift);
		if (shift.end <= shift.start) return `${label} ends before it starts.`;
		if (shift.start < event.startTime || shift.end > event.endTime) {
			return `${label} is outside the event's hours.`;
		}
		if (shift.end.getTime() - shift.start.getTime() > MAX_BOOKING_HOURS * HOUR) {
			return `${label} is too long: the booking system takes at most ${MAX_BOOKING_HOURS} hours.`;
		}
		const next = sorted[i + 1];
		if (next && next.start < shift.end) return `${label} overlaps ${shiftLabel(event, next)}.`;
	}
	return null;
}

/**
 * How far an event's shifts move when its hours change, in milliseconds. They follow an event
 * moved whole; when its length changes they stay where they are.
 */
export function shiftMove(before: Hours, after: Hours) {
	const start = after.startTime.getTime() - before.startTime.getTime();
	const end = after.endTime.getTime() - before.endTime.getTime();
	return start === end ? start : 0;
}

/**
 * The order to move bookings in, so none lands on hours another on the same position hasn't left
 * yet: the booking system refuses an overlap even for a moment. Moving back-to-back shifts later
 * starts from the last, earlier from the first. Any that only swap hours can't be ordered; they
 * come last.
 */
export function moveOrder<T extends { positionId: string; from: ShiftTimes; to: ShiftTimes }>(
	moves: T[]
): T[] {
	const positions = new Map<string, T[]>();
	for (const move of moves) {
		positions.set(move.positionId, [...(positions.get(move.positionId) ?? []), move]);
	}
	return [...positions.values()].flatMap((left) => {
		const ordered: T[] = [];
		while (left.length > 0) {
			const free = left.findIndex(
				(move) =>
					!left.some(
						(other) =>
							other !== move && other.from.start < move.to.end && other.from.end > move.to.start
					)
			);
			if (free === -1) return [...ordered, ...left];
			ordered.push(...left.splice(free, 1));
		}
		return ordered;
	});
}

export type WantedShift = ShiftTimes & { id?: string | null };

export type ShiftPlan<T extends Slot> = {
	add: ShiftTimes[];
	/** Slots kept, at new times. */
	move: (ShiftTimes & { slot: T })[];
	remove: T[];
	/** Whether the position goes back to one slot for the whole event. */
	addWhole: boolean;
};

/**
 * What turns a position's slots into the wanted shifts: a wanted shift is an existing one by its
 * ID, or else by the same times, so whoever is on it stays. No shifts means one slot for the event.
 */
export function planShifts<T extends Slot>(slots: T[], wanted: WantedShift[]): ShiftPlan<T> {
	const whole = slots.filter((slot) => !shiftOf(slot));
	const left = slots.filter((slot) => shiftOf(slot));
	if (wanted.length === 0) {
		return { add: [], move: [], remove: left, addWhole: whole.length === 0 };
	}

	const plan: ShiftPlan<T> = { add: [], move: [], remove: [], addWhole: false };
	const take = (match: (slot: T) => boolean) => {
		const index = left.findIndex(match);
		return index === -1 ? undefined : left.splice(index, 1)[0];
	};
	const same = (slot: T, { start, end }: ShiftTimes) =>
		slot.shiftStart?.getTime() === start.getTime() && slot.shiftEnd?.getTime() === end.getTime();

	const unmatched: WantedShift[] = [];
	for (const shift of wanted) {
		const slot = shift.id ? take((candidate) => candidate.shiftId === shift.id) : undefined;
		if (!slot) unmatched.push(shift);
		else if (!same(slot, shift)) plan.move.push({ slot, start: shift.start, end: shift.end });
	}
	for (const { start, end } of unmatched) {
		if (!take((slot) => same(slot, { start, end }))) plan.add.push({ start, end });
	}
	plan.remove = [...whole, ...left];
	return plan;
}
