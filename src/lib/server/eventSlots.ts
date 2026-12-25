import { and, eq, gt, isNull, lt, sql, type SQL } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { eventPositionsTable } from '$lib/db/schema/events';
import type { Hours } from '$lib/utils/shifts';

// Queries over roster slots. A slot is a position on an event, plus its shift when the position is
// split into shifts; a null shift ID is the position for the whole event.

/** Matches one shift's rows, or with none, the rows for a whole event. */
export const sameShift = (column: SQLiteColumn, shiftId: string | null | undefined) =>
	shiftId ? eq(column, shiftId) : isNull(column);

/** One slot on an event's roster. */
export const slotWhere = (eventId: string, position: string, shiftId: string | null | undefined) =>
	and(
		eq(eventPositionsTable.eventId, eventId),
		eq(eventPositionsTable.position, position),
		sameShift(eventPositionsTable.shiftId, shiftId)
	);

/** A date as the `timestamp` columns hold it. */
export const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** Rows whose hours, given as SQL in seconds, overlap these. Back-to-back ones don't. */
export const overlapping = (start: SQL, end: SQL, hours: Hours) =>
	and(lt(start, seconds(hours.endTime)), gt(end, seconds(hours.startTime)));

/** When a slot of this event runs, as SQL in seconds, inside a query on event_positions. */
export const slotStart = (event: Hours) =>
	sql`coalesce(${eventPositionsTable.shiftStart}, ${seconds(event.startTime)})`;
export const slotEnd = (event: Hours) =>
	sql`coalesce(${eventPositionsTable.shiftEnd}, ${seconds(event.endTime)})`;
