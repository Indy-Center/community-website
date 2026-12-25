import { feedbackSchema } from '$lib/forms/feedback';

import { fail, setError, superValidate } from 'sveltekit-superforms';
import { zod4 } from 'sveltekit-superforms/adapters';
import { feedbackTable } from '$lib/db/schema/feedback';
import { eq } from 'drizzle-orm';
import { usersTable } from '$lib/db/schema/users.js';
import { enqueueWithLarry, newFeedbackAlert } from '$lib/server/discord';
import { fetchAlertPeople } from '$lib/server/feedback';
import { feedbackPositions, onlineFeedbackPositions } from '$lib/feedbackPositions';
import { logger } from '$lib/server/logger';
import { fetchControllers } from '$lib/server/vatsim/vnasDataClient';
import type { VnasController } from '$lib/types/vnas';
import { pickableShownMember, pickableShownMemberQuery } from '$lib/members';

/** How long the page waits for vNAS, which only saves the pilot choosing the position. */
const VNAS_WAIT_MS = 3_000;

/** Who is online, or nobody when vNAS fails or is slow: the pilot then chooses the position. */
async function fetchOnline(): Promise<VnasController[]> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			fetchControllers(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('vNAS was too slow')), VNAS_WAIT_MS);
			})
		]);
	} catch (error) {
		logger.warn('Could not read who is online for the feedback form', error);
		return [];
	} finally {
		clearTimeout(timer);
	}
}

export const load = async ({ locals, params, url }) => {
	// Page data goes to every visitor's browser: only what the controller picker shows and searches
	const [form, members, online, catalogue] = await Promise.all([
		superValidate(zod4(feedbackSchema)),
		locals.db.query.usersTable.findMany({
			where: eq(usersTable.membership, 'controller'),
			...pickableShownMemberQuery
		}),
		fetchOnline(),
		locals.positions()
	]);
	const controllers = members.map(pickableShownMember).sort((a, b) => a.name.localeCompare(b.name));

	const onlinePositions = onlineFeedbackPositions(online, catalogue);

	// /feedback/<cid> links pre-select that controller so they can share their own feedback link
	if (params.cid) {
		const controller = controllers.find((c) => c.cid === params.cid);
		if (controller) {
			form.data.controllerId = controller.id;
			form.data.position = onlinePositions[controller.cid] ?? '';
		}
	}

	return {
		form,
		controllers,
		onlinePositions,
		user: locals.user
	};
};

export const actions = {
	default: async ({ request, locals, platform, url }) => {
		// You must be logged in to submit feedback
		if (!locals.user) {
			return fail(401, { message: 'Unauthorized' });
		}

		const form = await superValidate(request, zod4(feedbackSchema));

		if (!form.valid) {
			return fail(400, { form });
		}

		// With no catalogue to choose from, the form takes the position as text
		const positions = feedbackPositions(await locals.positions());
		if (positions.length && !positions.some((p) => p.radioName === form.data.position)) {
			return setError(form, 'position', 'Please select a position from the list');
		}

		logger.info(
			`User ${locals.user.id} submitted feedback for controller "${form.data.controllerId}"`
		);
		const [feedback] = await locals.db
			.insert(feedbackTable)
			.values({
				id: crypto.randomUUID(),
				submitterId: locals.user.id,
				controllerId: form.data.controllerId,
				rating: form.data.rating,
				// Every submission starts as new feedback; staff move it through review
				status: 'pending',
				position: form.data.position,
				callsign: form.data.callsign,
				feedback: form.data.feedback
			})
			.returning();

		const people = await fetchAlertPeople(locals.db, [feedback.submitterId, feedback.controllerId]);
		const submitter = people.get(feedback.submitterId);
		const controller = people.get(feedback.controllerId);
		if (submitter && controller) {
			await enqueueWithLarry(
				platform?.env.LARRY,
				newFeedbackAlert(
					feedback,
					{ submitter, controller },
					`${url.origin}/admin/feedback/${feedback.id}`
				)
			);
		}

		form.message = 'Feedback submitted successfully!';
		return { form };
	}
};
