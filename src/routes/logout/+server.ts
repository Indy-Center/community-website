import { identityEnabled, identityUrl, revokeToken } from '$lib/server/identity';
import { logger } from '$lib/server/logger';
import { deleteSessionTokenCookie, invalidateSession } from '$lib/server/session';
import { redirect, type RequestEvent } from '@sveltejs/kit';

// Signs out here, then everywhere: identity ends the member's sessions in every app.
export const GET = async (event: RequestEvent) => {
	const session = event.locals.session;

	if (session) {
		await invalidateSession(session.id, event.locals.db);
		if (session.data?.identityToken) {
			await revokeToken(session.data.identityToken).catch((err) =>
				logger.error("Couldn't revoke an identity token at sign-out", err)
			);
		}
	}

	deleteSessionTokenCookie(event.cookies);

	if (identityEnabled()) {
		const query = new URLSearchParams({ return_url: `${event.url.origin}/` });
		redirect(302, identityUrl(`/logout?${query}`));
	}
	redirect(302, '/');
};
