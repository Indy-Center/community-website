import { WorkerEntrypoint } from 'cloudflare:workers';
import {
	readAirportBookings,
	readAirportEvents,
	type AirportBooking,
	type AirportEvent
} from '$lib/server/airportReads';
import { bookingsApiFromEnv } from '$lib/server/bookingsApi';
import { cacheApiReadStore } from '$lib/server/keptReads';
import { createPositionsReader } from '$lib/server/positions';
import { drizzle } from '$lib/server/db';
import { readBio } from '$lib/server/memberBio';
import { runProcessRoster } from '$lib/server/triggers/processRoster.js';
import { runRemindBookings } from '$lib/server/triggers/remindBookings.js';
import { setEnv } from '@indy-center/adapter-cloudflare/env-shim';
import sv from '../.svelte-kit/cloudflare/_worker.js';

export default {
	fetch: sv.fetch,

	async scheduled(event, env, _ctx) {
		setEnv(env as unknown as Record<string, string | undefined>);
		// Workers' CacheStorage has a default cache that the DOM's type doesn't know about
		const store = cacheApiReadStore((caches as unknown as { default: Cache }).default);
		const bookings = bookingsApiFromEnv(
			env as unknown as Record<string, string | undefined>,
			store
		);
		const positions = createPositionsReader({
			cmsUrl: env.CMS_URL ?? 'https://cms.flyindycenter.com',
			store
		});
		// Independent jobs, so one failing doesn't stop the others; failures still fail the run
		const results = await Promise.allSettled([
			runProcessRoster({
				training: env.TRAINING,
				db: drizzle(env.DB),
				bookings,
				restrictions: {
					t2: env.VATSIM_BOOKING_T2_RESTRICTION_ID,
					simpleLocal: env.VATSIM_BOOKING_S_LC_RESTRICTION_ID
				},
				larry: env.LARRY,
				now: new Date(event.scheduledTime)
			}),
			runRemindBookings(env.LARRY, bookings, positions, new Date(event.scheduledTime))
		]);
		const errors = results.flatMap((result) =>
			result.status === 'rejected' ? [result.reason] : []
		);
		if (errors.length > 0) throw new AggregateError(errors, 'Scheduled job failed');
	}
} satisfies ExportedHandler<Cloudflare.Env>;

/**
 * The read-only RPC other Workers bind to (`entrypoint: "CommunityRpc"`): the training app
 * reads a teacher's bio here, the library an airport's events and bookings. A thin delegate: each
 * method hands the database or the booking system to a tested function. Callers keep their own copy
 * of its types (README, RPC for other Workers): change a method's shape only together with them.
 */
export class CommunityRpc extends WorkerEntrypoint<Cloudflare.Env> {
	getBio(cid: string): Promise<string | null> {
		return readBio(drizzle(this.env.DB), cid);
	}

	getAirportEvents(airport: string): Promise<AirportEvent[]> {
		return readAirportEvents(drizzle(this.env.DB), airport);
	}

	getAirportBookings(airport: string): Promise<AirportBooking[] | null> {
		const env = this.env as unknown as Record<string, string | undefined>;
		// Workers' CacheStorage has a default cache that the DOM's type doesn't know about
		const store = cacheApiReadStore((caches as unknown as { default: Cache }).default);
		return readAirportBookings(bookingsApiFromEnv(env, store), airport);
	}
}
