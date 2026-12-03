import { WorkerEntrypoint } from 'cloudflare:workers';
import type { CommunityRpc as Contract } from '$rpc';
import { bookingsApiFromEnv } from '$lib/server/bookingsApi';
import { cacheApiReadStore } from '$lib/server/keptReads';
import { createPositionsReader } from '$lib/server/positions';
import { drizzle } from '$lib/server/db';
import { removeEndedEventRoles } from '$lib/server/eventRoles';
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
				t2RestrictionId: env.VATSIM_BOOKING_T2_RESTRICTION_ID
			}),
			runRemindBookings(env.LARRY, bookings, positions, new Date(event.scheduledTime)),
			// Events are never deleted, so their Discord roles go once they're over
			removeEndedEventRoles(env.LARRY, drizzle(env.DB), new Date(event.scheduledTime))
		]);
		const errors = results.flatMap((result) =>
			result.status === 'rejected' ? [result.reason] : []
		);
		if (errors.length > 0) throw new AggregateError(errors, 'Scheduled job failed');
	}
} satisfies ExportedHandler<Cloudflare.Env>;

/**
 * The read-only RPC other Workers bind to (`entrypoint: "CommunityRpc"`); the training app
 * reads a teacher's bio here. A thin delegate: each method hands the database to a tested
 * function. Its contract is `rpc/src/index.ts`, and `src/worker.test.ts` fails the type check
 * if this class and it differ. A breaking change goes in a new class, `CommunityRpcV2`.
 */
export class CommunityRpc extends WorkerEntrypoint<Cloudflare.Env> implements Contract {
	getBio(cid: string): Promise<string | null> {
		return readBio(drizzle(this.env.DB), cid);
	}
}
