import { ulid } from 'ulid';
import { BANNER_MAX_MB } from '$lib/config/events';
import { logger } from '$lib/server/logger';

const ascii = (bytes: Uint8Array, start: number, end: number) =>
	String.fromCharCode(...bytes.subarray(start, end));

/** The image type a file's first bytes say it is; the browser's own claim isn't trusted. */
function imageType(bytes: Uint8Array) {
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return { extension: 'jpg', contentType: 'image/jpeg' };
	}
	if (bytes[0] === 0x89 && ascii(bytes, 1, 8) === 'PNG\r\n\x1a\n') {
		return { extension: 'png', contentType: 'image/png' };
	}
	if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') {
		return { extension: 'webp', contentType: 'image/webp' };
	}
	return null;
}

/**
 * Stores the banner a manager chose on the event form and answers with its public URL, an error
 * to show them, or neither when they chose no file. Each upload gets a name of its own, so it can
 * be cached for good, and a replaced banner stays, since other sites may show it.
 */
export async function uploadBanner(
	env: Pick<Cloudflare.Env, 'EVENT_BANNERS' | 'EVENT_BANNERS_URL'> | undefined,
	eventId: string,
	file: FormDataEntryValue | null
): Promise<{ url?: string; error?: string }> {
	// A form with no file chosen still posts an empty one
	if (!(file instanceof File) || file.size === 0) return {};
	if (file.size > BANNER_MAX_MB * 1024 * 1024) {
		return { error: `Choose a banner of ${BANNER_MAX_MB} MB or less` };
	}

	const bytes = new Uint8Array(await file.arrayBuffer());
	const type = imageType(bytes);
	if (!type) return { error: 'Choose a JPEG, PNG or WebP image' };

	if (!env?.EVENT_BANNERS || !env.EVENT_BANNERS_URL) {
		logger.error('EVENT_BANNERS or EVENT_BANNERS_URL is not set; banners cannot be uploaded');
		return { error: 'Banners can’t be uploaded right now. Use a banner URL instead' };
	}

	const key = `${eventId}/${ulid()}.${type.extension}`;
	try {
		await env.EVENT_BANNERS.put(key, bytes, {
			httpMetadata: {
				contentType: type.contentType,
				cacheControl: 'public, max-age=31536000, immutable'
			}
		});
	} catch (error) {
		logger.error(`Could not store the banner ${key}: ${error}`);
		return { error: 'The banner couldn’t be uploaded. Try again, or use a banner URL' };
	}
	return { url: `${env.EVENT_BANNERS_URL}/${key}` };
}
