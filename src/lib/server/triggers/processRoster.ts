import { syncBookingSystem, type BookingRestrictions } from '$lib/server/bookingRoster';
import { reportSyncProblems } from '$lib/server/bookingSyncAlerts';
import type { LarryBinding } from '$lib/server/larry';
import type { Database } from '$lib/server/db';
import type { BookingsClient } from '$lib/types/bookings';
import { syncMemberships } from '$lib/server/membership';
import { refreshRoster, type TrainingRoster } from '$lib/server/roster';
import { fetchFacilityInfo } from '$lib/server/vatsim/vatusaDataClient';
import type { VatusaFacilityInfo } from '$lib/types/vatusa';
import { staffPocsTable } from '$lib/db/schema/staff';
import { STAFF_POSITIONS } from '$lib/config/staff';
import { logger } from '$lib/server/logger';

/**
 * The five-minute job: refreshes the roster copy from the training app and, after a good
 * refresh, syncs memberships and the booking system (roster, T2 and S-LC) from it. The staff points of
 * contact come from VATUSA on their own, whatever the training app answers.
 */
export async function runProcessRoster({
	training,
	db,
	bookings,
	restrictions = {},
	larry,
	now = new Date()
}: {
	training: TrainingRoster;
	db: Database;
	bookings?: BookingsClient;
	restrictions?: BookingRestrictions;
	/** Where the booking sync's failures are posted (#bookings-alerts). */
	larry?: LarryBinding;
	now?: Date;
}) {
	await Promise.all([
		refreshAndSync(training, db, bookings, restrictions, larry, now),
		syncStaffPocs(db)
	]);
}

const NO_BOOKING_CLIENT = {
	what: 'Connect to the booking system',
	message:
		"The Worker has no VATSIM_BOOKING_API_URL or VATSIM_BOOKING_API_KEY, so the bookings page is empty and the booking system isn't synced. Check the repo variable and secret, then redeploy."
};

async function refreshAndSync(
	training: TrainingRoster,
	db: Database,
	bookings: BookingsClient | undefined,
	restrictions: BookingRestrictions,
	larry: LarryBinding | undefined,
	now: Date
) {
	if (!(await refreshRoster({ training, db }))) {
		logger.warn('Skipping the membership and booking syncs: the roster copy was not refreshed');
		// The booking system then goes stale, so the tech team hears of it (once, not every run)
		if (bookings) {
			await reportSyncProblems(
				larry,
				db,
				[
					{
						what: 'Refresh the roster from the training app',
						message:
							"The training app couldn't be read, or answered with no members, so the booking system wasn't synced"
					}
				],
				now
			);
		}
		return;
	}

	// Independent, so a booking system failure never holds up memberships; failures still fail the run
	const [memberships, booking] = await Promise.allSettled([
		syncMemberships(db),
		syncBookingSystem(bookings, db, restrictions)
	]);
	// No client means the Worker is missing the booking system's URL or key: bookings and the sync
	// are off with nothing to fail, so say so rather than stay silent
	const problems = !bookings
		? [NO_BOOKING_CLIENT]
		: booking.status === 'fulfilled'
			? booking.value
			: null;
	if (problems) await reportSyncProblems(larry, db, problems, now);
	if (memberships.status === 'rejected') throw memberships.reason;
}

async function syncStaffPocs(db: Database) {
	let info: VatusaFacilityInfo;
	try {
		info = await fetchFacilityInfo();
	} catch (error) {
		logger.warn('Keeping the staff points of contact: VATUSA could not be read', error);
		return;
	}
	const pocs = STAFF_POSITIONS.map((position) => ({
		position: position.key,
		cid: String(info[position.key.toLowerCase() as keyof VatusaFacilityInfo] ?? 0)
	})).filter((poc) => poc.cid !== '0');
	await db.batch([
		db.delete(staffPocsTable),
		...pocs.map((poc) => db.insert(staffPocsTable).values(poc))
	]);
	logger.info(`Synced ${pocs.length} staff points of contact`);
}
