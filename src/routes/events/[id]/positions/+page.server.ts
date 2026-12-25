import { eventsTable, eventPositionsTable } from '$lib/db/schema/events';
import { eq, and } from 'drizzle-orm';
import { redirect, fail } from '@sveltejs/kit';
import { canManageEvents } from '$lib/utils/permissions.js';
import { fetchArtccInformation } from '$lib/server/vatsim/vnasDataClient.js';
import { superValidate } from 'sveltekit-superforms';
import { zod4 } from 'sveltekit-superforms/adapters';
import { z } from 'zod';
import { readAvailableCredentials, readHeldCredentials } from '$lib/server/roster';
import {
	coversPosition,
	monitorIsFree,
	readIsMentor,
	readMentors
} from '$lib/server/eventTraining';
import { memberName, memberNameColumns, memberPickerColumns } from '$lib/members';
import {
	readBookingProblems,
	resyncEvent,
	syncAssignment,
	syncEvent,
	syncShifts,
	type BookingAlerts,
	type ResyncSummary
} from '$lib/server/eventBookings';
import { refreshBriefing } from '$lib/server/eventBriefing';
import { saveShifts } from '$lib/server/eventShifts';
import { sameShift, slotWhere } from '$lib/server/eventSlots';
import { formatPosition } from '$lib/utils/bookings';
import { MAX_SHIFTS, shiftOf } from '$lib/utils/shifts';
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

	const [
		artccInformation,
		credentials,
		bookingProblems,
		positionLog,
		mentors,
		canScheduleTraining
	] = await Promise.all([
		fetchArtccInformation(),
		readAvailableCredentials(locals.db),
		readBookingProblems(locals.db, params.id),
		readPositionLog(locals.db, params.id),
		readMentors(locals.db),
		readIsMentor(locals.db, locals.user)
	]);

	return {
		event,
		users,
		credentials,
		artccInformation,
		bookingProblems,
		positionLog,
		// Who can monitor a student, and whether this manager may put one on a position
		mentors,
		canScheduleTraining,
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
	if (done.rateLimited) {
		return {
			level: 'caution',
			message: `${did}${plural(done.failed, 'booking')} still to go: the booking system only takes so many changes at a time. Wait 15 minutes, then resync again.`
		};
	}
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
	// The shift, when the position is split into them
	shiftId: z.string().default(''),
	userId: z.string().optional().nullable(),
	// Who monitors them, when they are a student training on the position
	monitorUserId: z.string().optional().nullable()
});

/**
 * Who a manager is putting on a position, checked: a controller certified on it (no monitor), or a
 * student training on it. Only a mentor or instructor can schedule a student, and another must
 * monitor them. `needsMonitor` asks the page for one.
 */
async function checkAssignee(
	locals: App.Locals,
	positionId: string,
	userId: string,
	monitorUserId: string | null | undefined
): Promise<
	| { ok: true; monitorUserId: string | null }
	| { ok: false; status: number; error: string; needsMonitor?: boolean }
> {
	const [member, catalogue] = await Promise.all([
		locals.db.query.usersTable.findFirst({
			where: (users, { eq }) => eq(users.id, userId),
			columns: { cid: true, firstName: true, lastName: true, preferredName: true }
		}),
		locals.positions()
	]);
	if (!member) return { ok: false, status: 400, error: 'That member no longer exists.' };
	if (catalogue.length === 0) {
		return {
			ok: false,
			status: 503,
			error: "We couldn't check certifications right now. Please try again later."
		};
	}

	const held = await readHeldCredentials(locals.db, member.cid);
	if (coversPosition(catalogue, held, positionId)) return { ok: true, monitorUserId: null };

	const uncertified = `${memberName(member)} isn't certified for this position.`;
	if (!held) {
		return {
			ok: false,
			status: 400,
			error: `${uncertified} They aren't on the roster, so they can't train on it either.`
		};
	}
	if (!(await readIsMentor(locals.db, locals.user))) {
		return {
			ok: false,
			status: 403,
			error: `${uncertified} Only a mentor or instructor can schedule them on it, as training.`
		};
	}
	if (!monitorUserId) {
		return { ok: false, status: 400, error: 'Choose who monitors them.', needsMonitor: true };
	}
	if (monitorUserId === userId) {
		return { ok: false, status: 400, error: "A student can't monitor themselves." };
	}
	if (!(await readMentors(locals.db)).some(({ id }) => id === monitorUserId)) {
		return { ok: false, status: 400, error: 'The monitor must be a mentor or instructor.' };
	}
	return { ok: true, monitorUserId };
}

const addPositionSchema = z.object({
	position: z.array(z.string().min(1)).min(1)
});

// A position with every shift it has, or just one of them
const removePositionSchema = z.object({
	position: z.string().min(1),
	shiftId: z.string().default('')
});

// The shifts positions are split into, as the page sends them: JSON, with times in UTC. An ID says
// which existing shift one is. None puts the positions back to one slot for the whole event.
const shiftsSchema = z
	.string()
	.transform((text, ctx) => {
		try {
			return JSON.parse(text) as unknown;
		} catch {
			ctx.addIssue({ code: 'custom', message: 'Not a list of shifts' });
			return z.NEVER;
		}
	})
	.pipe(
		z
			.array(
				z.object({
					id: z.string().nullish(),
					start: z.iso.datetime().transform((time) => new Date(time)),
					end: z.iso.datetime().transform((time) => new Date(time))
				})
			)
			.max(MAX_SHIFTS)
	);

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
				where: slotWhere(params.id, form.data.positionId, form.data.shiftId)
			})
		]);
		if (!event || !previous) {
			return fail(404, { form, error: 'That position is no longer on this event.' });
		}

		let monitorUserId: string | null = null;
		if (form.data.userId) {
			const { positionId, userId } = form.data;
			const checked = await checkAssignee(locals, positionId, userId, form.data.monitorUserId);
			if (!checked.ok) {
				const { status, error, needsMonitor = false } = checked;
				return fail(status, { form, error, needsMonitor });
			}
			monitorUserId = checked.monitorUserId;
		}

		const updated = await locals.db
			.update(eventPositionsTable)
			.set({
				userId: form.data.userId || null,
				monitorUserId,
				updatedAt: new Date()
			})
			.where(
				and(
					slotWhere(params.id, form.data.positionId, form.data.shiftId),
					monitorUserId ? monitorIsFree(locals.db, event, previous, monitorUserId) : undefined
				)
			)
			.returning({ position: eventPositionsTable.position });
		if (updated.length === 0) {
			return fail(409, {
				form,
				error: 'That monitor already has a student at that time. Choose someone else.'
			});
		}

		const change = { previousUserId: previous.userId, userId: form.data.userId || null };
		await logPositionChange(locals.db, params.id, form.data.positionId, {
			...change,
			byUserId: locals.session?.userId ?? null,
			shift: shiftOf(previous)
		});

		// Once the roster is out, changes to it follow onto the booking calendar
		await syncAssignment(
			locals.bookings,
			locals.db,
			event,
			previous,
			change,
			alertsFor(platform, url)
		);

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

		const { position, shiftId } = form.data;
		const [event, removed] = await Promise.all([
			locals.db.query.eventsTable.findFirst({ where: eq(eventsTable.id, params.id) }),
			locals.db
				.delete(eventPositionsTable)
				.where(
					and(
						eq(eventPositionsTable.eventId, params.id),
						eq(eventPositionsTable.position, position),
						shiftId ? sameShift(eventPositionsTable.shiftId, shiftId) : undefined
					)
				)
				.returning()
		]);

		for (const slot of removed) {
			const change = { previousUserId: slot.userId, userId: null };
			await logPositionChange(locals.db, params.id, position, {
				...change,
				byUserId: locals.session?.userId ?? null,
				shift: shiftOf(slot)
			});
			if (event) {
				await syncAssignment(
					locals.bookings,
					locals.db,
					event,
					slot,
					change,
					alertsFor(platform, url)
				);
			}
		}

		await refreshBriefing(platform?.env.LARRY, locals.db, locals.positions, params.id, url.origin);

		return { success: true };
	},

	// Splits one or more positions into shifts, changes the ones they have, or takes them away
	saveShifts: async ({ locals, request, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const sent = await request.formData();
		const positions = [...new Set(sent.getAll('positions').map(String))].filter(Boolean);
		const shifts = shiftsSchema.safeParse(String(sent.get('shifts') ?? ''));
		if (positions.length === 0 || !shifts.success) {
			return fail(400, { error: 'Give every shift a start and an end.' });
		}

		const [event, catalogue] = await Promise.all([
			locals.db.query.eventsTable.findFirst({ where: eq(eventsTable.id, params.id) }),
			locals.positions()
		]);
		if (!event) return fail(404, { error: 'Event not found.' });

		const result = await saveShifts(locals.db, event, positions, shifts.data, (id) =>
			formatPosition(
				catalogue.find((position) => position.id === id),
				id
			)
		);
		if (!result.ok) return fail(result.status, { error: result.message });

		logger.info(`User ${locals.user?.id} changed shifts on event ${params.id}`, {
			positions,
			shifts: shifts.data.length
		});
		await syncShifts(locals.bookings, locals.db, event, result.moved, alertsFor(platform, url));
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
