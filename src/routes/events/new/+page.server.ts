import { eventsTable } from '$lib/db/schema/events';
import { eventSchema } from '$lib/forms/events';
import { uploadBanner } from '$lib/server/eventBanners';
import { fetchEvents } from '$lib/server/vatsim/vatsimDataClient';
import { canManageEvents } from '$lib/utils/permissions';
import { redirect } from '@sveltejs/kit';
import { fail, setError, superValidate } from 'sveltekit-superforms';
import { zod4 } from 'sveltekit-superforms/adapters';
import { logger } from '$lib/server/logger';

export const load = async ({ locals, params, url }) => {
	if (!canManageEvents(locals.roles)) {
		return redirect(302, '/');
	}

	const vatsimEvents = await fetchEvents();

	// Check for importId to pre-fill form from VATSIM event
	const importId = url.searchParams.get('importId');
	let prefilledData: any = {};

	if (importId) {
		const vatsimEvent = vatsimEvents.find((event) => event.id === Number(importId));
		if (vatsimEvent) {
			prefilledData = {
				name: vatsimEvent.name,
				type: 'support',
				description: vatsimEvent.description,
				bannerUrl: vatsimEvent.banner || '',
				startTime: new Date(vatsimEvent.start_time),
				endTime: new Date(vatsimEvent.end_time)
			};
		}
	}

	const form =
		Object.keys(prefilledData).length > 0
			? await superValidate(prefilledData, zod4(eventSchema))
			: await superValidate(zod4(eventSchema));

	return {
		vatsimEvents,
		form
	};
};

export const actions = {
	default: async ({ request, locals, platform }) => {
		if (!canManageEvents(locals.roles)) {
			return redirect(302, '/');
		}
		const formData = await request.formData();
		const form = await superValidate(formData, zod4(eventSchema));

		if (!form.valid) {
			const vatsimEvents = await fetchEvents();
			return fail(400, { form, vatsimEvents });
		}

		const id = crypto.randomUUID();
		const banner = await uploadBanner(platform?.env, id, formData.get('banner'));
		if (banner.error) {
			setError(form, 'bannerUrl', banner.error);
			return fail(400, { form, vatsimEvents: await fetchEvents() });
		}

		logger.info(`User ${locals.user?.id} created new event "${form.data.name}"`);
		const [savedEvent] = await locals.db
			.insert(eventsTable)
			.values({
				id,
				name: form.data.name,
				description: form.data.description,
				bannerUrl: banner.url ?? form.data.bannerUrl,
				type: form.data.type,
				rosterType: form.data.rosterType,
				bookingLink: form.data.rosterType === 'none' && form.data.bookingLink,
				startTime: form.data.startTime,
				endTime: form.data.endTime,
				isPublished: false
			})
			.returning();

		return redirect(302, `/events/${savedEvent.id}`);
	}
};
