import { syncEvent } from '$lib/server/eventBookings';
import { refreshBriefing } from '$lib/server/eventBriefing';
import { findMonitorClash, readMentors } from '$lib/server/eventTraining';
import { moveShifts } from '$lib/server/eventShifts';
import { eventPositionsTable, eventsTable } from '$lib/db/schema/events';
import { shiftLabel, shiftMove, shiftOf } from '$lib/utils/shifts';
import { eventSchema } from '$lib/forms/events';
import { uploadBanner } from '$lib/server/eventBanners';
import { fetchEvents } from '$lib/server/vatsim/vatsimDataClient';
import { canManageEvents } from '$lib/utils/permissions.js';
import { redirect } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { fail, setError, superValidate } from 'sveltekit-superforms';
import { zod4 } from 'sveltekit-superforms/adapters';
import { logger } from '$lib/server/logger';

export const load = async ({ locals, params }) => {
	if (!canManageEvents(locals.roles)) {
		return redirect(302, '/');
	}

	const event = await locals.db.query.eventsTable.findFirst({
		where: eq(eventsTable.id, params.id),
		with: {
			positions: true
		}
	});

	if (!event) {
		return redirect(302, '/events');
	}

	const vatsimEvents = await fetchEvents();

	const form = await superValidate(
		{
			name: event.name,
			description: event.description,
			bannerUrl: event.bannerUrl,
			type: event.type as 'community' | 'support',
			rosterType: event.rosterType as 'open' | 'assigned' | 'none',
			bookingLink: event.bookingLink,
			// The schema reads times as the UTC ISO strings the form posts
			startTime: event.startTime.toISOString(),
			endTime: event.endTime.toISOString()
		},
		zod4(eventSchema)
	);

	return {
		vatsimEvents,
		form
	};
};

export const actions = {
	default: async ({ request, locals, params, platform, url }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}
		const formData = await request.formData();
		const form = await superValidate(formData, zod4(eventSchema));

		if (!form.valid) {
			const vatsimEvents = await fetchEvents();
			return fail(400, { form, vatsimEvents });
		}

		const [before, slots] = await Promise.all([
			locals.db.query.eventsTable.findFirst({ where: eq(eventsTable.id, params.id) }),
			locals.db.query.eventPositionsTable.findMany({
				where: eq(eventPositionsTable.eventId, params.id)
			})
		]);
		if (!before) return redirect(302, '/events');

		// Shifts move with an event moved whole. When its length changes they stay put, so they must
		// still fit inside it.
		const move = shiftMove(before, form.data);
		const outside =
			move === 0 &&
			slots
				.flatMap((slot) => shiftOf(slot) ?? [])
				.find(({ start, end }) => start < form.data.startTime || end > form.data.endTime);
		if (outside) {
			setError(
				form,
				outside.start < form.data.startTime ? 'startTime' : 'endTime',
				`The shift ${shiftLabel(before, outside)} would be outside these hours. Change the shifts on Edit Positions first.`
			);
			return fail(400, { form, vatsimEvents: await fetchEvents() });
		}

		// A monitor has one student at a time, so new hours can't put theirs at two events at once
		const clash =
			form.data.rosterType !== 'none' && (await findMonitorClash(locals.db, before, form.data));
		if (clash) {
			const monitor = (await readMentors(locals.db)).find(({ id }) => id === clash.monitorUserId);
			setError(
				form,
				'startTime',
				`${monitor?.name ?? 'A monitor on this roster'} is monitoring another student at "${clash.eventName}" then. Change the monitor first.`
			);
			return fail(400, { form, vatsimEvents: await fetchEvents() });
		}

		const banner = await uploadBanner(platform?.env, params.id, formData.get('banner'));
		if (banner.error) {
			setError(form, 'bannerUrl', banner.error);
			return fail(400, { form, vatsimEvents: await fetchEvents() });
		}

		logger.info(`User ${locals.user?.id} updated event "${form.data.name}" (${params.id})`);
		const [savedEvent] = await locals.db
			.update(eventsTable)
			// isPublished is deliberately not set here: publishing is controlled only by
			// the togglePublish action, so saving an edit must not change it
			.set({
				name: form.data.name,
				description: form.data.description,
				bannerUrl: banner.url ?? form.data.bannerUrl,
				type: form.data.type,
				rosterType: form.data.rosterType,
				bookingLink: form.data.rosterType === 'none' && form.data.bookingLink,
				startTime: form.data.startTime,
				endTime: form.data.endTime
			})
			.where(eq(eventsTable.id, params.id))
			.returning();

		await moveShifts(locals.db, params.id, move);

		// New hours, or a roster type change, move the controllers' bookings with them
		if (savedEvent) {
			await syncEvent(locals.bookings, locals.db, before, savedEvent, {
				larry: platform?.env.LARRY,
				origin: url.origin
			});
		}
		// A posted briefing names the event and its start
		await refreshBriefing(platform?.env.LARRY, locals.db, locals.positions, params.id, url.origin);

		return redirect(302, `/events/${params.id}`);
	}
};
