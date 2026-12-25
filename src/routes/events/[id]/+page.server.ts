import {
	eventBriefingsTable,
	eventsTable,
	eventPositionsTable,
	eventPositionRequestsTable
} from '$lib/db/schema/events';
import { and, asc, eq, isNull, not, notExists } from 'drizzle-orm';
import { redirect, fail } from '@sveltejs/kit';
import { canManage, canManageEvents, isEventSignupProhibited, Role } from '$lib/utils/permissions';
import { fetchArtccInformation } from '$lib/server/vatsim/vnasDataClient.js';
import { isBefore, subHours } from 'date-fns';
import { isSignUpClosed } from '$lib/utils/events';
import { canWorkEvents, certifiedPositionIds } from '$lib/utils/eventSignUp';
import { fetchBookingsDuring } from '$lib/server/bookings';
import { readHeldCredentials } from '$lib/server/roster';
import { logger } from '$lib/server/logger';
import { superValidate } from 'sveltekit-superforms';
import { zod4 } from 'sveltekit-superforms/adapters';
import { z } from 'zod';
import { DISCORD_LIMIT } from '$lib/utils/briefing';
import { shownMember, shownMemberQuery } from '$lib/members';
import {
	cancelEvent,
	clearBookingProblems,
	readBookingProblems,
	syncAssignment,
	syncEvent,
	type BookingAlerts
} from '$lib/server/eventBookings';
import { clearPositionLog, logPositionChange } from '$lib/server/eventPositionLog';
import { overlapping, slotEnd, slotStart, slotWhere } from '$lib/server/eventSlots';
import { shiftOf, slotHours } from '$lib/utils/shifts';

// Where a failed booking is reported: the tech team's bookings-alerts channel, through Larry
const alertsFor = (platform: App.Platform | undefined, url: URL): BookingAlerts => ({
	larry: platform?.env.LARRY,
	origin: url.origin
});
import {
	briefingDraft,
	clearBriefing,
	isPosted,
	refreshBriefing,
	saveBriefingDraft,
	sendBriefing,
	sessionOf
} from '$lib/server/eventBriefing';

export const load = async ({ locals, params, url }) => {
	const manager = canManageEvents(locals.roles);
	const [found, sentBriefing, catalogue, bookingProblems, held] = await Promise.all([
		locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id),
			with: {
				positions: {
					orderBy: (positions) => [asc(positions.shiftStart)],
					with: { user: shownMemberQuery, monitor: shownMemberQuery }
				},
				positionRequests: {
					columns: { userId: true, comments: true, createdAt: true },
					with: { user: shownMemberQuery }
				}
			}
		}),
		// Only event managers write and send briefings
		manager
			? locals.db.query.eventBriefingsTable.findFirst({
					where: eq(eventBriefingsTable.eventId, params.id)
				})
			: undefined,
		// For the briefing, and for which positions the visitor is certified on
		manager || locals.user ? locals.positions() : [],
		// What the booking system refused, for managers to pass on to the tech team
		manager ? readBookingProblems(locals.db, params.id) : [],
		locals.user ? readHeldCredentials(locals.db, locals.user.cid) : null
	]);

	if (!found) {
		return redirect(302, '/events');
	}

	// Page data goes to every visitor's browser: of each member, only their shown name and initials
	const event = {
		...found,
		positions: found.positions.map((position) => ({
			...position,
			user: position.user ? shownMember(position.user) : null,
			// Set while the holder is a student training on the position
			monitor: position.monitor ? shownMember(position.monitor) : null
		})),
		positionRequests: found.positionRequests.map((request) => ({
			...request,
			user: shownMember(request.user)
		}))
	};

	// Get ARTCC information for position display enhancement
	let artccInformation = null;
	if (event.rosterType !== 'none' && event.isRosterPublished) {
		try {
			artccInformation = await fetchArtccInformation();
		} catch (error) {
			logger.error('Failed to fetch ARTCC information:', error);
		}
	}

	// What the briefing modal starts from (the post, or the draft), and how long the post is before
	// anything is typed
	const briefing = manager
		? {
				sent: isPosted(sentBriefing),
				draft: !!sentBriefing && !isPosted(sentBriefing),
				text: sentBriefing?.text ?? '',
				briefUrl: sentBriefing?.briefUrl ?? '',
				session: sessionOf(sentBriefing),
				fixedLength: briefingDraft(
					found,
					event.positions.map(({ position, user, ...slot }) => ({
						positionId: position,
						shift: shiftOf(slot),
						holder: user && { cid: user.cid, name: user.name }
					})),
					catalogue,
					url.origin
				).fixed
			}
		: null;

	// Which positions the visitor may take; the actions below check again
	const canRequest = canWorkEvents(locals.user?.membership, held);
	const certified = new Set(canRequest ? certifiedPositionIds(catalogue, held!) : []);

	// Where controllers book positions themselves, what's already booked then, so they can coordinate
	const takesBookings =
		event.bookingLink && event.rosterType === 'none' && event.endTime > new Date();
	const bookedPositions = takesBookings
		? await fetchBookingsDuring(locals.bookings, locals.db, event, !!locals.user)
		: null;

	return {
		event,
		takesBookings,
		bookedPositions,
		canRequest,
		certifiedPositions: event.positions
			.map(({ position }) => position)
			.filter((position) => certified.has(position)),
		briefing,
		bookingProblems,
		artccInformation,
		userRoles: locals.roles,
		userId: locals.session?.userId
	};
};

const NOT_CERTIFIED = 'Only rostered controllers with a certification can take event positions';

// A position on the roster, on one of its shifts if it has them
const slotSchema = z.object({
	position: z.string().min(1),
	shiftId: z.string().default('')
});

const requestPositionSchema = z.object({
	comments: z.string().optional()
});

const briefingFields = z.object({
	text: z.string().max(DISCORD_LIMIT).default(''),
	// When and where controllers are briefed; the two count only while the box is ticked
	hasSession: z.boolean().default(false),
	sessionTime: z.string().default(''),
	sessionPlace: z.string().trim().max(100, 'Use 100 characters or fewer.').default(''),
	// Larry's link buttons take http(s) addresses of up to 512 characters
	briefUrl: z
		.string()
		.trim()
		.max(512, 'Use a link of 512 characters or fewer.')
		.refine((value) => !value || /^https?:\/\/\S+$/.test(value), {
			message: 'Enter a full web address, starting with https://.'
		})
		.default('')
});

const briefingSchema = briefingFields.superRefine((briefing, ctx) => {
	if (!briefing.hasSession) return;
	if (isNaN(Date.parse(briefing.sessionTime))) {
		ctx.addIssue({ code: 'custom', path: ['sessionTime'], message: 'Set the date and time.' });
	}
	if (!briefing.sessionPlace) {
		ctx.addIssue({ code: 'custom', path: ['sessionPlace'], message: 'Say where it is.' });
	}
});

// The briefing as it is kept and posted, from a valid form
const briefingInput = (data: z.infer<typeof briefingFields>) => ({
	text: data.text,
	briefUrl: data.briefUrl || null,
	session: data.hasSession ? { time: new Date(data.sessionTime), place: data.sessionPlace } : null
});

export const actions = {
	saveBriefingDraft: async ({ locals, request, params }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const form = await superValidate(request, zod4(briefingSchema));
		if (!form.valid) {
			return fail(400, { form, briefing: { message: 'Check the briefing and try again.' } });
		}

		const result = await saveBriefingDraft(locals.db, params.id, briefingInput(form.data));
		if (!result.ok) {
			return fail(result.status, { form, briefing: { message: result.message } });
		}

		logger.info(`User ${locals.user?.id} saved the briefing draft for event ${params.id}`);
		return { form, briefing: { drafted: true } };
	},

	sendBriefing: async ({ locals, request, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const form = await superValidate(request, zod4(briefingSchema));
		if (!form.valid) {
			return fail(400, { form, briefing: { message: 'Check the briefing and try again.' } });
		}

		const result = await sendBriefing(
			platform?.env.LARRY,
			locals.db,
			await locals.positions(),
			params.id,
			briefingInput(form.data),
			url.origin
		);
		if (!result.ok) {
			return fail(result.status, { form, briefing: { message: result.message } });
		}

		logger.info(`User ${locals.user?.id} sent the briefing for event ${params.id}`);
		return { form, briefing: { sent: true, missed: result.missed } };
	},

	delete: async ({ locals, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		// Take the roster off the booking calendar while we still know who is on it
		const doomed = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});
		if (doomed) await cancelEvent(locals.bookings, locals.db, doomed, alertsFor(platform, url));
		// The briefing post stays in Discord
		await clearBriefing(locals.db, params.id);
		await clearBookingProblems(locals.db, params.id);
		await clearPositionLog(locals.db, params.id);

		await locals.db.delete(eventsTable).where(eq(eventsTable.id, params.id));

		return redirect(302, '/events');
	},
	dismissBookingProblems: async ({ locals, params }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		await clearBookingProblems(locals.db, params.id);
		logger.info(`User ${locals.user?.id} dismissed the booking problems of event ${params.id}`);
		return { success: true };
	},

	togglePublish: async ({ locals, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}

		const before = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});

		await locals.db
			.update(eventsTable)
			.set({ isPublished: not(eventsTable.isPublished) })
			.where(eq(eventsTable.id, params.id));

		const event = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});

		// Publishing the event sets its roster to released if it's an open roster
		// We could probably do this in the update above but it was hurting my brain
		if (event && event.rosterType === 'open' && event.isPublished) {
			await locals.db
				.update(eventsTable)
				.set({ isRosterPublished: true })
				.where(eq(eventsTable.id, params.id));
		}

		// Publishing puts an open roster's controllers on the booking calendar; hiding takes them off
		const after = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});
		if (before && after) {
			await syncEvent(locals.bookings, locals.db, before, after, alertsFor(platform, url));
		}

		return redirect(302, `/events/${params.id}`);
	},

	signUpForPosition: async ({ locals, request, params, platform, url }) => {
		if (!locals.session?.userId) {
			return redirect(302, '/auth/login');
		}

		const form = await superValidate(request, zod4(slotSchema));

		// Check if user is prohibited from signing up
		if (isEventSignupProhibited(locals.roles)) {
			return fail(403, { error: 'You are not permitted to sign up for event positions', form });
		}

		if (!form.valid) {
			return fail(400, { form });
		}

		// Check if event exists and roster is published
		const event = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});

		if (!event || isSignUpClosed(event)) {
			return fail(400, { error: 'Event roster is not available for sign-up', form });
		}

		const thisSlot = slotWhere(params.id, form.data.position, form.data.shiftId);
		const [held, catalogue, slot] = await Promise.all([
			locals.user ? readHeldCredentials(locals.db, locals.user.cid) : null,
			locals.positions(),
			locals.db.query.eventPositionsTable.findFirst({ where: thisSlot })
		]);

		if (!canWorkEvents(locals.user?.membership, held)) {
			return fail(403, { error: NOT_CERTIFIED, form });
		}
		if (catalogue.length === 0) {
			return fail(503, {
				error: "We couldn't check your certifications right now. Please try again later.",
				form
			});
		}
		if (!certifiedPositionIds(catalogue, held).includes(form.data.position)) {
			return fail(403, { error: "You aren't certified for this position", form });
		}

		if (!slot) {
			return fail(409, { error: "That position isn't open any more", form });
		}

		// The member's positions on this event at the same time. They may work several shifts, but
		// only one position at once.
		const theirs = locals.db
			.select({ position: eventPositionsTable.position })
			.from(eventPositionsTable)
			.where(
				and(
					eq(eventPositionsTable.eventId, params.id),
					eq(eventPositionsTable.userId, locals.session.userId),
					overlapping(slotStart(event), slotEnd(event), slotHours(slot, event))
				)
			);

		// Take the position only if nobody holds it and they hold no other then, checked in the update
		// itself so sign-ups at the same moment can't get around either
		const taken = await locals.db
			.update(eventPositionsTable)
			.set({
				userId: locals.session.userId,
				updatedAt: new Date()
			})
			.where(and(thisSlot, isNull(eventPositionsTable.userId), notExists(theirs)))
			.returning({ position: eventPositionsTable.position });
		if (taken.length === 0) {
			const holdsOne = (await theirs).length > 0;
			return fail(409, {
				error: holdsOne
					? shiftOf(slot)
						? 'You already have a position at that time'
						: 'You already have a position for this event'
					: "That position isn't open any more",
				form
			});
		}

		const change = { previousUserId: null, userId: locals.session.userId };
		await logPositionChange(locals.db, params.id, form.data.position, {
			...change,
			byUserId: locals.session.userId,
			shift: shiftOf(slot)
		});

		// An open roster books people as they sign up
		await syncAssignment(locals.bookings, locals.db, event, slot, change, alertsFor(platform, url));

		await refreshBriefing(platform?.env.LARRY, locals.db, locals.positions, params.id, url.origin);

		return { success: true };
	},

	// Members give up only their own position; event managers remove others on the roster page
	unassignFromPosition: async ({ locals, request, params, platform, url }) => {
		if (!locals.session?.userId) {
			return redirect(302, '/auth/login');
		}

		const form = await superValidate(request, zod4(slotSchema));

		if (!form.valid) {
			return fail(400, { form });
		}

		const event = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});
		if (!event || isSignUpClosed(event)) {
			return fail(400, { error: 'Sign-up for this event is closed', form });
		}

		const released = await locals.db
			.update(eventPositionsTable)
			.set({
				userId: null,
				monitorUserId: null,
				updatedAt: new Date()
			})
			.where(
				and(
					slotWhere(params.id, form.data.position, form.data.shiftId),
					eq(eventPositionsTable.userId, locals.session.userId)
				)
			)
			.returning();
		const [slot] = released;
		if (!slot) {
			return fail(403, { error: "You don't hold this position", form });
		}

		const change = { previousUserId: locals.session.userId, userId: null };
		await logPositionChange(locals.db, params.id, form.data.position, {
			...change,
			byUserId: locals.session.userId,
			shift: shiftOf(slot)
		});

		await syncAssignment(locals.bookings, locals.db, event, slot, change, alertsFor(platform, url));

		await refreshBriefing(platform?.env.LARRY, locals.db, locals.positions, params.id, url.origin);

		return { success: true };
	},

	requestPosition: async ({ locals, request, params }) => {
		if (!locals.session?.userId) {
			return redirect(302, '/auth/login');
		}

		const form = await superValidate(request, zod4(requestPositionSchema));

		if (!form.valid) {
			return fail(400, { form });
		}

		const held = locals.user ? await readHeldCredentials(locals.db, locals.user.cid) : null;
		if (!canWorkEvents(locals.user?.membership, held)) {
			return fail(403, { error: NOT_CERTIFIED, form });
		}

		// Check if event exists and is assigned roster type
		const event = await locals.db.query.eventsTable.findFirst({
			where: eq(eventsTable.id, params.id)
		});

		if (!event || event.rosterType !== 'assigned') {
			return fail(400, { error: 'Position requests are not available for this event', form });
		}

		// Check if user already has a request for this event
		const existingRequest = await locals.db.query.eventPositionRequestsTable.findFirst({
			where: (requests, { and, eq }) =>
				and(eq(requests.eventId, params.id), eq(requests.userId, locals.session!.userId))
		});

		if (existingRequest) {
			return fail(400, { error: 'You already have a position request for this event', form });
		}

		// Create position request
		await locals.db.insert(eventPositionRequestsTable).values({
			id: crypto.randomUUID(),
			eventId: params.id,
			userId: locals.session.userId,
			comments: form.data.comments
		});

		return { success: true };
	}
};
