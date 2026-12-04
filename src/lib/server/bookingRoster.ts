import { vatsimControllersTable } from '$lib/db/schema/vatsimControllers';
import type { Database } from '$lib/server/db';
import type { SyncProblem } from '$lib/server/bookingSyncAlerts';
import { logger } from '$lib/server/logger';
import { fetchRoster } from '$lib/server/vatsim/vatusaDataClient';
import type { BookingsClient } from '$lib/types/bookings';
import {
	endorsementChanges,
	hasChanges,
	holdsSimpleLocal,
	holdsT2,
	rosterChanges,
	toBookingMembers,
	type RosterController
} from '$lib/utils/bookingRoster';

/** The booking system's restrictions we endorse controllers on, by ID; each is off while unset. */
export type BookingRestrictions = {
	/** Indy Center (T2), the VATSIM_BOOKING_T2_RESTRICTION_ID setting. */
	t2?: string;
	/** S-LC, the VATSIM_BOOKING_S_LC_RESTRICTION_ID setting. */
	simpleLocal?: string;
};

// Each restriction: what it's called in the logs, its setting, and who should hold it
const RESTRICTIONS = [
	{ key: 't2', label: 'T2', setting: 'VATSIM_BOOKING_T2_RESTRICTION_ID', holds: holdsT2 },
	{
		key: 'simpleLocal',
		label: 'S-LC',
		setting: 'VATSIM_BOOKING_S_LC_RESTRICTION_ID',
		holds: holdsSimpleLocal
	}
] as const;

const warnedUnset = new Set<string>();

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Brings the booking system in line with the roster copy, after each good roster refresh:
 *
 * - **Roster.** Every rostered controller, home and visiting, with their rating, home flag and
 *   mentor flag. Only when something differs is the whole roster sent; the booking system removes
 *   anyone left out.
 * - **Restrictions.** Every rostered controller holding T2-CTR is endorsed on the Indy Center (T2)
 *   restriction, and every one holding S-LC on the S-LC restriction; anyone else's
 *   endorsement is revoked. Each is off while its setting is missing.
 *
 * Both compare what the booking system has with what it should have, so a failed run is put right
 * by the next. Failures are logged and returned, for #bookings-alerts, never thrown: this must not
 * hold up the membership sync.
 */
export async function syncBookingSystem(
	client: BookingsClient | undefined,
	db: Database,
	restrictions: BookingRestrictions
): Promise<SyncProblem[]> {
	if (!client) return [];
	const problems: SyncProblem[] = [];
	const failed = (what: string, error: unknown, cid?: number) => {
		logger.error(`${what}${cid === undefined ? '' : ` for ${cid}`} failed`, error);
		problems.push({ what, ...(cid === undefined ? {} : { cid }), message: reason(error) });
	};

	const active = RESTRICTIONS.flatMap((restriction) => {
		const id = restrictions[restriction.key];
		if (id) return [{ ...restriction, id }];
		if (!warnedUnset.has(restriction.setting)) {
			warnedUnset.add(restriction.setting);
			logger.warn(`${restriction.setting} is not set; ${restriction.label} sync is off`);
		}
		return [];
	});

	// Each read may fail on its own; whatever arrives is used
	const [controllers, home, current, ...granted] = await Promise.all([
		db
			.select({
				cid: vatsimControllersTable.cid,
				rating: vatsimControllersTable.rating,
				roles: vatsimControllersTable.roles,
				certification: vatsimControllersTable.certification,
				endorsements: vatsimControllersTable.endorsements
			})
			.from(vatsimControllersTable),
		// VATUSA's outages aren't ours to fix: logged, not alerted
		fetchRoster('home').then(
			(data) => (Array.isArray(data) ? new Set(data.map((m) => String(m.cid))) : null),
			(error) => (logger.warn('Could not read the VATUSA home roster', error), null)
		),
		client.listMembers().catch((error) => (failed('Read the booking system roster', error), null)),
		...active.map(({ id, label }) =>
			client
				.listEndorsements(id)
				.catch(
					(error) => (failed(`Read the ${label} endorsements (restriction ${id})`, error), null)
				)
		)
	]);

	if (controllers.length === 0) {
		logger.warn('Not syncing the booking system: the roster copy is empty');
		return [{ what: 'Sync the booking system', message: 'The roster copy is empty' }];
	}

	// Roster first, so a new controller is on the booking system's roster before being endorsed
	if (home && current) {
		await pushRoster(client, controllers, home, current, failed);
	} else if (!home) {
		logger.warn('Not syncing the booking system roster: VATUSA home roster unavailable');
	}

	for (const [i, restriction] of active.entries()) {
		const endorsements = granted[i];
		if (!endorsements) continue;
		const { grant, revoke } = endorsementChanges(controllers, endorsements, restriction.holds);
		await pushEndorsements(client, restriction, grant, revoke, failed);
	}
	return problems;
}

type Failed = (what: string, error: unknown, cid?: number) => void;

async function pushRoster(
	client: BookingsClient,
	controllers: RosterController[],
	home: Set<string>,
	current: Awaited<ReturnType<BookingsClient['listMembers']>>,
	failed: Failed
) {
	const { members, skipped } = toBookingMembers(controllers, home);
	if (skipped.length > 0) {
		logger.warn(`Leaving ${skipped.length} controllers off the booking system roster: no rating`, {
			cids: skipped
		});
	}

	const changes = rosterChanges(current, members);
	if (!hasChanges(changes)) return;

	try {
		await client.replaceMembers(members);
		logger.info(
			`Updated the booking system roster: ${changes.added.length} added, ${changes.changed.length} changed, ${changes.removed.length} removed`,
			changes
		);
	} catch (error) {
		failed('Update the booking system roster', error);
	}
}

async function pushEndorsements(
	client: BookingsClient,
	{ id, label }: { id: string; label: string },
	grant: number[],
	revoke: ReturnType<typeof endorsementChanges>['revoke'],
	failed: Failed
) {
	// One at a time, so one failure doesn't stop the rest
	for (const cid of grant) {
		try {
			await client.grantEndorsement(id, cid);
			logger.info(`Granted ${label} to ${cid}`);
		} catch (error) {
			failed(`Grant ${label}`, error, cid);
		}
	}
	for (const endorsement of revoke) {
		try {
			await client.revokeEndorsement(id, endorsement.id);
			logger.info(`Revoked ${label} from ${endorsement.cid}`);
		} catch (error) {
			failed(`Revoke ${label}`, error, endorsement.cid);
		}
	}
}
