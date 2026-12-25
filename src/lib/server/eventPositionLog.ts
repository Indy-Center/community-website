import { eq } from 'drizzle-orm';
import { eventPositionLogTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { logger } from '$lib/server/logger';
import type { ShiftTimes } from '$lib/utils/shifts';

/**
 * Records a change of hands on one roster position: `previousUserId` left it and `userId` took it
 * (either may be null), changed by `byUserId`, on one `shift` when it has them. Nothing is written when nobody changed. Never
 * throws: a log write must not fail the roster change it records.
 */
export async function logPositionChange(
	db: Database,
	eventId: string,
	positionId: string,
	{
		previousUserId,
		userId,
		byUserId,
		shift
	}: {
		previousUserId?: string | null;
		userId?: string | null;
		byUserId: string | null;
		shift?: ShiftTimes | null;
	}
) {
	if ((previousUserId ?? null) === (userId ?? null)) return;

	// In a swap, the old holder leaves a moment before the new one takes over, so the log reads in order
	const now = Date.now();
	const entry = (user: string, action: 'selected' | 'deselected') => ({
		id: crypto.randomUUID(),
		eventId,
		positionId,
		userId: user,
		shiftStart: shift?.start ?? null,
		shiftEnd: shift?.end ?? null,
		action,
		byUserId,
		createdAt: new Date(action === 'deselected' ? now - 1 : now)
	});
	const rows = [
		...(previousUserId ? [entry(previousUserId, 'deselected')] : []),
		...(userId ? [entry(userId, 'selected')] : [])
	];

	try {
		await db.insert(eventPositionLogTable).values(rows);
	} catch (error) {
		logger.error(`Could not log the change to position ${positionId} of ${eventId}`, { error });
	}
}

const named = {
	columns: { id: true, firstName: true, lastName: true, preferredName: true }
} as const;

/** An event's position log, newest first, with the controller's and changer's names. */
export const readPositionLog = (db: Database, eventId: string) =>
	db.query.eventPositionLogTable.findMany({
		where: eq(eventPositionLogTable.eventId, eventId),
		orderBy: (log, { desc }) => [desc(log.createdAt)],
		with: { user: named, by: named }
	});

/** Removes an event's log, with the event. */
export const clearPositionLog = (db: Database, eventId: string) =>
	db.delete(eventPositionLogTable).where(eq(eventPositionLogTable.eventId, eventId));
