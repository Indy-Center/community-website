import { eq } from 'drizzle-orm';
import { bookingSyncAlertsTable } from '$lib/db/schema/bookingSync';
import type { Database } from '$lib/server/db';
import { enqueueWithLarry } from '$lib/server/discord';
import { LarryChannel, type LarryBinding, type LarryMessage } from '$lib/server/larry';
import { logger } from '$lib/server/logger';

/**
 * One thing the roster cron's booking sync couldn't do: which step (`what`, such as "Grant T2"),
 * and the booking system's (or our) reason, with the CID it was for, if any.
 */
export type SyncProblem = { what: string; cid?: number; message: string };

/** How often a problem that lasts is posted again. */
export const REALERT_MS = 24 * 60 * 60_000;

const ROW_ID = 'roster-sync';

// Discord's limits: 25 fields an embed, 1024 characters a field value
const MAX_FIELDS = 20;
const clip = (text: string, max = 1024) =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** What the problems are, ignoring their order, so the same failure isn't posted twice. */
export const problemsSignature = (problems: SyncProblem[]) =>
	problems
		.map(({ what, cid, message }) => `${what}|${cid ?? ''}|${message}`)
		.sort()
		.join('\n');

/**
 * The tech team's alert that the booking system's roster or restriction endorsements (T2, S-LC)
 * are out of step with ours: one message listing every step that failed and why. The cron tries
 * again every five minutes, so fixing the cause is enough; nothing needs pressing.
 */
export function bookingSyncAlert(problems: SyncProblem[]): LarryMessage {
	// Same step and reason together, so one refusal for many controllers is one field
	const grouped = new Map<string, { what: string; message: string; cids: number[] }>();
	for (const { what, cid, message } of problems) {
		const key = `${what}|${message}`;
		const group = grouped.get(key) ?? { what, message, cids: [] };
		if (cid !== undefined) group.cids.push(cid);
		grouped.set(key, group);
	}
	const groups = [...grouped.values()];
	const shown = groups.slice(0, MAX_FIELDS);
	const more = groups.length - shown.length;

	return {
		channel: LarryChannel.BOOKINGS_ALERTS,
		embeds: [
			{
				title: `❌ Booking system sync failed (${problems.length} ${problems.length === 1 ? 'problem' : 'problems'})`,
				description: clip(
					[
						"The roster cron couldn't bring the booking system's roster or restriction endorsements (T2, S-LC) in line with ours, so controllers may be refused bookings they should get. It tries again every five minutes: fix the cause and it catches up. This is posted again only if the problems change, or daily while they last.",
						more > 0 ? `…and ${more} more kinds of failure, in the Worker logs.` : ''
					]
						.filter(Boolean)
						.join('\n\n'),
					4096
				),
				color: 0xed4245,
				fields: shown.map(({ what, message, cids }) => ({
					name: clip(cids.length > 1 ? `${what} (${cids.length} controllers)` : what, 256),
					value: clip(
						[
							...(cids.length > 0 ? [`**CID:** ${cids.join(', ')}`] : []),
							`**Reason:** ${message}`
						].join('\n')
					),
					inline: false
				})),
				timestamp: new Date().toISOString()
			}
		],
		allowedMentions: { parse: [] }
	};
}

/**
 * Posts the sync's problems to #bookings-alerts through Larry, unless the same ones were posted
 * in the last day. A clean sync forgets the last alert, so a problem that comes back is posted
 * again. Never throws, so it can't fail the cron.
 */
export async function reportSyncProblems(
	larry: LarryBinding | undefined,
	db: Database,
	problems: SyncProblem[],
	now: Date
) {
	try {
		const where = eq(bookingSyncAlertsTable.id, ROW_ID);
		if (problems.length === 0) {
			await db.delete(bookingSyncAlertsTable).where(where);
			return;
		}

		const signature = problemsSignature(problems);
		const last = await db.query.bookingSyncAlertsTable.findFirst({ where });
		const recent = last && now.getTime() - last.alertedAt.getTime() < REALERT_MS;
		if (last?.signature === signature && recent) return;

		if (!(await enqueueWithLarry(larry, bookingSyncAlert(problems)))) return;
		const row = { id: ROW_ID, signature, alertedAt: now };
		await db
			.insert(bookingSyncAlertsTable)
			.values(row)
			.onConflictDoUpdate({ target: bookingSyncAlertsTable.id, set: row });
	} catch (error) {
		logger.error('Could not report the booking sync problems', error);
	}
}
