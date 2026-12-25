import { and, eq, inArray, isNull } from 'drizzle-orm';
import { eventPositionsTable, type Event } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import type { MovedShift } from '$lib/server/eventBookings';
import { slotWhere } from '$lib/server/eventSlots';
import { findBusyMonitor } from '$lib/server/eventTraining';
import { inGroups } from '$lib/utils/inGroups';
import {
	hoursOverlap,
	planShifts,
	shiftLabel,
	shiftOf,
	shiftsProblem,
	slotHours,
	type Slot,
	type WantedShift
} from '$lib/utils/shifts';

export type SaveShiftsResult =
	| { ok: true; moved: MovedShift[] }
	| { ok: false; status: number; message: string };

const refuse = (status: number, message: string): SaveShiftsResult => ({
	ok: false,
	status,
	message
});

/**
 * Splits positions on an event's roster into these shifts, or with none, back into one slot each
 * for the whole event. A shift that stays keeps its controller, at its new times if they changed.
 * Refuses, changing nothing, when it would drop a controller or put one, or a monitor, in two
 * places at once. `moved` is the held shifts whose bookings must follow.
 */
export async function saveShifts(
	db: Database,
	event: Event,
	positions: string[],
	wanted: WantedShift[],
	positionName: (positionId: string) => string
): Promise<SaveShiftsResult> {
	const problem = shiftsProblem(event, wanted);
	if (problem) return refuse(400, problem);

	const roster = await db.query.eventPositionsTable.findMany({
		where: eq(eventPositionsTable.eventId, event.id),
		with: { user: { columns: { firstName: true, lastName: true, preferredName: true } } }
	});
	type Row = (typeof roster)[number];
	const nameOf = ({ user }: Row) =>
		user ? user.preferredName || `${user.firstName} ${user.lastName}` : 'A controller';
	const describe = (slot: Slot) => {
		const shift = shiftOf(slot);
		const when = shift ? shiftLabel(event, shift) : 'the whole event';
		return `${positionName(slot.position)} for ${when}`;
	};

	const plans = positions.map((position) => {
		const slots = roster.filter((row) => row.position === position);
		return { position, slots, ...planShifts(slots, wanted) };
	});
	if (plans.some(({ slots }) => slots.length === 0)) {
		return refuse(404, 'That position is no longer on this event.');
	}

	const dropped = plans.flatMap(({ remove }) => remove).find((slot) => slot.userId);
	if (dropped) {
		return refuse(
			409,
			`${nameOf(dropped)} is on ${describe(dropped)}, which this would remove. Take them off it first.`
		);
	}

	// Everyone's hours as they would be, to check the shifts that move
	const moves = plans.flatMap(({ move }) => move);
	const after = roster.map((row) => {
		const moved = moves.find(({ slot }) => slot === row);
		return {
			row,
			hours: moved ? { startTime: moved.start, endTime: moved.end } : slotHours(row, event)
		};
	});
	for (const { slot } of moves) {
		if (!slot.userId) continue;
		const mine = after.find(({ row }) => row === slot)!;
		const clash = after.find(
			({ row, hours }) =>
				row !== slot &&
				(row.userId === slot.userId ||
					(slot.monitorUserId && row.monitorUserId === slot.monitorUserId)) &&
				hoursOverlap(hours, mine.hours)
		);
		if (clash) {
			const who = clash.row.userId === slot.userId ? nameOf(slot) : `${nameOf(slot)}'s monitor`;
			return refuse(409, `${who} would also be on ${describe(clash.row)} at the same time.`);
		}
		if (slot.monitorUserId) {
			const busy = await findBusyMonitor(db, event.id, slot.monitorUserId, mine.hours);
			if (busy) {
				return refuse(
					409,
					`${nameOf(slot)}'s monitor has another student at "${busy.eventName}" at that time.`
				);
			}
		}
	}

	// In groups, not a query each: a long event's roster runs to hundreds of shifts, and D1 limits
	// both the queries in a request and the values in a query. New shifts go in before old ones come
	// out, so a refusal below never leaves a position with none.
	const added = plans.flatMap(({ position, slots, add, addWhole }) => {
		const { requiredCertifications, requiredEndorsements } = slots[0];
		const row = { eventId: event.id, position, requiredCertifications, requiredEndorsements };
		return [
			...(addWhole ? [{ ...row, shiftId: null, shiftStart: null, shiftEnd: null }] : []),
			...add.map(({ start, end }) => ({
				...row,
				shiftId: crypto.randomUUID(),
				shiftStart: start,
				shiftEnd: end
			}))
		];
	});
	for (const rows of inGroups(added, 10)) await db.insert(eventPositionsTable).values(rows);

	// Someone may have signed up since the roster was read: never drop them
	const removed = plans.flatMap(({ remove }) => remove);
	const drops = [
		...inGroups(
			removed.flatMap(({ shiftId }) => shiftId ?? []),
			50
		).map((ids) => ({ size: ids.length, where: inArray(eventPositionsTable.shiftId, ids) })),
		...inGroups(
			removed.flatMap(({ shiftId, position }) => (shiftId ? [] : position)),
			50
		).map((ids) => ({
			size: ids.length,
			where: and(isNull(eventPositionsTable.shiftId), inArray(eventPositionsTable.position, ids))
		}))
	];
	for (const { size, where } of drops) {
		const gone = await db
			.delete(eventPositionsTable)
			.where(
				and(eq(eventPositionsTable.eventId, event.id), where, isNull(eventPositionsTable.userId))
			)
			.returning({ position: eventPositionsTable.position });
		if (gone.length < size) {
			return refuse(409, 'The roster just changed. Reload the page and try again.');
		}
	}

	for (const { slot, start, end } of moves) {
		await db
			.update(eventPositionsTable)
			.set({ shiftStart: start, shiftEnd: end, updatedAt: new Date() })
			.where(slotWhere(event.id, slot.position, slot.shiftId));
	}

	return {
		ok: true,
		moved: moves.flatMap(({ slot }) => {
			const from = shiftOf(slot);
			return slot.userId && from ? { shiftId: from.id, from } : [];
		})
	};
}

/** Moves every shift of an event by `move` milliseconds, with the event. */
export async function moveShifts(db: Database, eventId: string, move: number) {
	if (move === 0) return;
	const rows = await db.query.eventPositionsTable.findMany({
		where: eq(eventPositionsTable.eventId, eventId)
	});
	const by = (date: Date) => new Date(date.getTime() + move);
	// Shifts at the same hours move together, a few dozen IDs at a time for D1's limit
	const groups = new Map<string, { start: Date; end: Date; ids: string[] }>();
	for (const row of rows) {
		const shift = shiftOf(row);
		if (!shift) continue;
		const key = `${shift.start.getTime()}-${shift.end.getTime()}`;
		const group = groups.get(key) ?? { ...shift, ids: [] };
		group.ids.push(shift.id);
		groups.set(key, group);
	}
	for (const { start, end, ids } of groups.values()) {
		for (const some of inGroups(ids, 50)) {
			await db
				.update(eventPositionsTable)
				.set({ shiftStart: by(start), shiftEnd: by(end) })
				.where(
					and(eq(eventPositionsTable.eventId, eventId), inArray(eventPositionsTable.shiftId, some))
				);
		}
	}
}
