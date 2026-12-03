import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '$lib/server/db';
import { seedMember, testDb } from '$lib/testing/db';
import { clearPositionLog, logPositionChange, readPositionLog } from './eventPositionLog';

let db: Database;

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
		user: { id: 'user-alex', email: 'alex@private.example.test' }
	});
});

describe('the position log', () => {
	it('records a controller signing up and withdrawing, with their names, newest first', async () => {
		await logPositionChange(db, 'event-1', 'pos-twr', {
			userId: 'user-jane',
			byUserId: 'user-jane'
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		await logPositionChange(db, 'event-1', 'pos-twr', {
			previousUserId: 'user-jane',
			userId: null,
			byUserId: 'user-jane'
		});

		const log = await readPositionLog(db, 'event-1');

		expect(log.map(({ action, positionId, userId }) => [action, positionId, userId])).toEqual([
			['deselected', 'pos-twr', 'user-jane'],
			['selected', 'pos-twr', 'user-jane']
		]);
		expect(log[0].user).toMatchObject({ firstName: 'Jane', lastName: 'Doe' });
		expect(log[0].createdAt).toBeInstanceOf(Date);
	});

	it('records both sides when a manager hands a position to someone else', async () => {
		await logPositionChange(db, 'event-1', 'pos-twr', {
			previousUserId: 'user-jane',
			userId: 'user-alex',
			byUserId: 'user-manager'
		});

		const log = await readPositionLog(db, 'event-1');

		// Newest first: the new holder above the one they replaced
		expect(log.map((entry) => [entry.action, entry.userId, entry.byUserId])).toEqual([
			['selected', 'user-alex', 'user-manager'],
			['deselected', 'user-jane', 'user-manager']
		]);
	});

	it('writes nothing when nobody changed, and is removed with its event', async () => {
		await logPositionChange(db, 'event-1', 'pos-twr', {
			previousUserId: 'user-jane',
			userId: 'user-jane',
			byUserId: 'user-jane'
		});
		expect(await readPositionLog(db, 'event-1')).toEqual([]);

		await logPositionChange(db, 'event-1', 'pos-twr', { userId: 'user-jane', byUserId: null });
		await clearPositionLog(db, 'event-1');
		expect(await readPositionLog(db, 'event-1')).toEqual([]);
	});
});
