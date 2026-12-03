import { eventsTable, eventPositionsTable } from '$lib/db/schema/events';
import { eq, and } from 'drizzle-orm';
import { redirect, fail } from '@sveltejs/kit';
import { canManageEvents } from '$lib/utils/permissions.js';
import { fetchArtccInformation } from '$lib/server/vatsim/vnasDataClient.js';
import { superValidate } from 'sveltekit-superforms';
import { zod4 } from 'sveltekit-superforms/adapters';
import { z } from 'zod';
import { readAvailableCredentials } from '$lib/server/roster';
import { memberNameColumns, memberPickerColumns } from '$lib/members';
import {
	readBookingProblems,
	resyncEvent,
	syncAssignment,
	syncEvent,
	type BookingAlerts,
	type ResyncSummary
} from '$lib/server/eventBookings';
import { refreshBriefing } from '$lib/server/eventBriefing';
import { logPositionChange, readPositionLog } from '$lib/server/eventPositionLog';
import { logger } from '$lib/server/logger';

// Where a failed booking is reported: the tech team's bookings-alerts channel, through Larry
const alertsFor = (platform: App.Platform | undefined, url: URL): BookingAlerts => ({
	larry: platform?.env.LARRY,
	origin: url.origin
});

export const load = async ({ locals, params, depends }) => {
	if (!canManageEvents(locals.roles)) {
		return redirect(302, '/');
	}

	// Event managers need not be admins: send names and initials, never emails or Connect data
	const shownUser = { columns: memberNameColumns };

	const event = await locals.db.query.eventsTable.findFirst({
		where: eq(eventsTable.id, params.id),
		with: {
			positions: {
				with: { user: shownUser }
			},
			positionRequests: {
				columns: { userId: true, comments: true, createdAt: true },
				with: { user: shownUser }
			}
		}
	});

	if (!event) {
		return redirect(302, '/events');
	}

	const users = await locals.db.query.usersTable.findMany({
		columns: memberPickerColumns,
		orderBy: (users, { asc }) => [asc(users.firstName), asc(users.lastName)]
	});

	const [artccInformation, credentials, bookingProblems, positionLog] = await Promise.all([
		fetchArtccInformation(),
		readAvailableCredentials(locals.db),
		readBookingProblems(locals.db, params.id),
		readPositionLog(locals.db, params.id)
	]);

	return {
		event,
		users,
		credentials,
		artccInformation,
		bookingProblems,
		positionLog,
		// Resync needs the booking system
		canResync: !!locals.bookings
	};
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// What the manager is told after a resync
function resyncMessage(done: ResyncSummary): { level: 'success' | 'caution'; message: string } {
	const changes = [
		done.booked && `booked ${plural(done.booked, 'controller')}`,
		done.moved && `moved ${plural(done.moved, 'booking')} to the event's hours`,
		done.cancelled && `cancelled ${plural(done.cancelled, 'leftover booking')}`
	].filter(Boolean);
	const did = changes.length > 0 ? `Resynced: ${changes.join(', ')}. ` : '';
	if (done.failed > 0) {
		return {
			level: 'caution',
			message: `${did}${plural(done.failed, 'booking')} still failed, listed on this page. The tech team was alerted.`
		};
	}
	return { level: 'success', message: did.trim() || 'Everything was already on the calendar.' };
}

const updateAssignmentSchema = z.object({
	positionId: z.string().min(1),
	userId: z.string().optional().nullable()
});

const addPositionSchema = z.object({
	position: z.array(z.string().min(1)).min(1)
});

const removePositionSchema = z.object({
	position: z.string().min(1)
});

export const actions = {
	updateAssignment: async ({ locals, request, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const form = await superValidate(request, zod4(updateAssignmentSchema));

		if (!form.valid) {
			return fail(400, { form });
		}

		const [event, previous] = await Promise.all([
			locals.db.query.eventsTable.findFirst({ where: eq(eventsTable.id, params.id) }),
			locals.db.query.eventPositionsTable.findFirst({
				where: and(
					eq(eventPositionsTable.position, form.data.positionId),
					eq(eventPositionsTable.eventId, params.id)
				),
				columns: { userId: true }
			})
		]);

		await locals.db
			.update(eventPositionsTable)
			.set({
				userId: form.data.userId || null,
				updatedAt: new Date()
			})
			.where(
				and(
					eq(eventPositionsTable.position, form.data.positionId),
					eq(eventPositionsTable.eventId, params.id)
				)
			);

		const change = { previousUserId: previous?.userId, userId: form.data.userId || null };
		await logPositionChange(locals.db, params.id, form.data.positionId, {
			...change,
			byUserId: locals.session?.userId ?? null
		});

		// Once the roster is out, changes to it follow onto the booking calendar
		if (event) {
			await syncAssignment(
				locals.bookings,
				locals.db,
				event,
				form.data.positionId,
				change,
				alertsFor(platform, url)
			);
		}

		await refreshBriefing(platform?.env.LARRY, locals.db, locals.positions, params.id, url.origin);

		return { success: true };
	},

	addPosition: async ({ locals, request, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const form = await superValidate(request, zod4(addPositionSchema));

		if (!form.valid) {
			return fail(400, { form });
		}

		const positions = form.data.position;

		// Check for existing positions
		const existingPositions = await Promise.all(
			positions.map((position) =>
				locals.db.query.eventPositionsTable.findFirst({
					where: (eventPositions, { and, eq }) =>
						and(eq(eventPositions.eventId, params.id), eq(eventPositions.position, position))
				})
			)
		);

		const duplicates = positions.filter((_, index) => existingPositions[index]);
		if (duplicates.length > 0) {
			return fail(400, { error: `Positions already exist: ${duplicates.join(', ')}`, form });
		}

		// Insert all positions
		await locals.db.insert(eventPositionsTable).values(
			positions.map((position) => ({
				eventId: params.id,
				position,
				userId: null
			}))
		);

		await refreshBriefing(platform?.env.LARRY, locals.db, locals.positions, params.id, url.origin);

		return { success: true };
	},

	removePosition: async ({ locals, request, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const form = await superValidate(request, zod4(removePositionSchema));

		if (!form.valid) {
			return fail(400, { form });
		}

		const [event, previous] = await Promise.all([
			locals.db.query.eventsTable.findFirst({ where: eq(eventsTable.id, params.id) }),
			locals.db.query.eventPositionsTable.findFirst({
				where: and(
					eq(eventPositionsTable.eventId, params.id),
					eq(eventPositionsTable.position, form.data.position)
				),
				columns: { userId: true }
			})
		]);

		await locals.db
			.delete(eventPositionsTable)
			.where(
				and(
					eq(eventPositionsTable.eventId, params.id),
					eq(eventPositionsTable.position, form.data.position)
				)
			);

		const change = { previousUserId: previous?.userId, userId: null };
		await logPositionChange(locals.db, params.id, form.data.position, {
			...change,
			byUserId: locals.session?.userId ?? null
		});

		if (event) {
			await syncAssignment(
				locals.bookings,
				locals.db,
				event,
				form.data.position,
				change,
				alertsFor(platform, url)
			);
		}

		await refreshBriefing(platform?.env.LARRY, locals.db, locals.positions, params.id, url.origin);

		return { success: true };
	},

	// Puts the booking calendar right for this event, after a failure's cause is fixed
	resyncBookings: async ({ locals, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const event = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});
		if (!event)
			return fail(404, { resync: { level: 'danger' as const, message: 'Event not found' } });
		if (!locals.bookings) {
			return fail(503, {
				resync: {
					level: 'danger' as const,
					message: 'The booking system is not set up on this site.'
				}
			});
		}

		try {
			const done = await resyncEvent(locals.bookings, locals.db, event, alertsFor(platform, url));
			logger.info(`User ${locals.user?.id} resynced the bookings of event ${params.id}`, done);
			return { resync: resyncMessage(done) };
		} catch (error) {
			logger.error(`Could not resync the bookings of event ${params.id}`, { error });
			const reason = error instanceof Error ? error.message : String(error);
			return fail(502, {
				resync: {
					level: 'danger' as const,
					message: `Couldn't read the booking calendar, so nothing changed: ${reason}`
				}
			});
		}
	},

	toggleRosterPublished: async ({ locals, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const event = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});

		if (!event) {
			return { error: 'Event not found' };
		}

		await locals.db
			.update(eventsTable)
			.set({
				isRosterPublished: !event.isRosterPublished,
				updatedAt: new Date()
			})
			.where(eq(eventsTable.id, params.id));

		// Publishing an assigned roster is what puts its controllers on the booking calendar
		const after = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});
		if (after) await syncEvent(locals.bookings, locals.db, event, after, alertsFor(platform, url));

		return { success: true };
	}
};
