import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '$lib/server/db';
import type { LarryBinding } from '$lib/server/larry';
import { testDb } from '$lib/testing/db';
import { fakeLarry, type FakeLarry } from '$lib/testing/larry';
import {
	bookingSyncAlert,
	REALERT_MS,
	reportSyncProblems,
	type SyncProblem
} from './bookingSyncAlerts';

// Every CID here is made up; the repository is public.
const NOW = new Date('2026-12-04T03:00:00Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);
const refused: SyncProblem[] = [
	{ what: 'Grant T2', cid: 1000001, message: 'CID is not on your roster' },
	{ what: 'Grant T2', cid: 1000002, message: 'CID is not on your roster' }
];

let db: Database;
let larry: FakeLarry;
const report = (problems: SyncProblem[], at = NOW) =>
	reportSyncProblems(larry as unknown as LarryBinding, db, problems, at);

beforeEach(async () => {
	db = await testDb();
	larry = fakeLarry();
});

describe('bookingSyncAlert', () => {
	it('posts to bookings-alerts, one field per step and reason, pinging nobody', () => {
		const message = bookingSyncAlert([
			...refused,
			{ what: 'Read the S-LC endorsements (restriction 40)', message: 'HTTP 500' }
		]);

		expect(message.channel).toBe('bookings-alerts');
		expect(message.allowedMentions).toEqual({ parse: [] });
		const [embed] = message.embeds!;
		expect(embed.title).toContain('3 problems');
		expect(embed.fields).toEqual([
			{
				name: 'Grant T2 (2 controllers)',
				value: '**CID:** 1000001, 1000002\n**Reason:** CID is not on your roster',
				inline: false
			},
			{
				name: 'Read the S-LC endorsements (restriction 40)',
				value: '**Reason:** HTTP 500',
				inline: false
			}
		]);
	});
});

describe('reportSyncProblems', () => {
	it('posts problems once, not every five-minute run', async () => {
		await report(refused);
		await report([...refused].reverse(), later(5 * 60_000));

		expect(larry.queued).toHaveLength(1);
	});

	it('posts again when the problems change', async () => {
		await report(refused);
		await report(refused.slice(0, 1), later(5 * 60_000));

		expect(larry.queued).toHaveLength(2);
	});

	it('posts again daily while the same problems last', async () => {
		await report(refused);
		await report(refused, later(REALERT_MS));

		expect(larry.queued).toHaveLength(2);
	});

	it('forgets the alert after a clean run, so a problem that comes back is posted', async () => {
		await report(refused);
		await report([], later(5 * 60_000));
		await report(refused, later(10 * 60_000));

		expect(larry.queued).toHaveLength(2);
	});

	it('posts nothing for a clean run', async () => {
		await report([]);

		expect(larry.queued).toEqual([]);
	});

	it("tries again next run when Larry won't take the alert, and never throws", async () => {
		larry = fakeLarry({ postError: new Error('Larry is down') });
		await expect(report(refused)).resolves.toBeUndefined();

		larry = fakeLarry();
		await report(refused, later(5 * 60_000));

		expect(larry.queued).toHaveLength(1);
	});
});
