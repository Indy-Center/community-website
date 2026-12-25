import type { CmsPosition } from '$lib/types/bookings';
import type { VnasController } from '$lib/types/vnas';

/** A position as a pilot knows it, to pick on the feedback form. */
export type FeedbackPosition = {
	/** The CMS's radio name, which is what feedback saves: "Indianapolis Approach". */
	radioName: string;
	/** What a search matches besides the name, in lower case. */
	terms: string;
};

/**
 * The catalogue's positions as pilots know them: one per radio name, in order of name, so every
 * approach sector is just "Indianapolis Approach". Leaves out what no pilot talks to: retired
 * positions, traffic management, and the emergency (`_EM_`) ones.
 */
export function feedbackPositions(positions: readonly CmsPosition[]): FeedbackPosition[] {
	const byName = new Map<string, CmsPosition[]>();
	for (const position of positions) {
		if (position.retired || /_EM_|_TMU$/.test(position.callsign)) continue;
		byName.set(position.radioName, [...(byName.get(position.radioName) ?? []), position]);
	}

	return [...byName]
		.map(([radioName, group]) => {
			const terms = [
				radioName,
				// What everyone calls it, whichever way the catalogue has it
				/^(Indianapolis|Indy) /.test(radioName) ? 'Indy Indianapolis' : '',
				// The K makes the callsign's airport match as ICAO too: KIND_F_APP has both IND and KIND
				...group.flatMap((p) => [`K${p.callsign}`, (p.frequency / 1_000_000).toFixed(3)])
			];
			return { radioName, terms: terms.join(' ').toLowerCase() };
		})
		.sort((a, b) => a.radioName.localeCompare(b.radioName));
}

/**
 * The position each controller online is on, by CID, as the form lists it. Found by its vNAS id.
 * Someone on a position the form doesn't list is left out.
 */
export function onlineFeedbackPositions(
	controllers: readonly VnasController[],
	catalogue: readonly CmsPosition[]
): Record<string, string> {
	const listed = new Set(feedbackPositions(catalogue).map((p) => p.radioName));
	return Object.fromEntries(
		controllers.flatMap((controller) => {
			const position = catalogue.find((p) => p.id === controller.primaryPositionId);
			return position && listed.has(position.radioName)
				? [[String(controller.vatsimData.cid), position.radioName]]
				: [];
		})
	);
}

/** The positions with every word typed: "indy app", "IND_F_APP", "124.95". */
export function searchFeedbackPositions(positions: readonly FeedbackPosition[], query: string) {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return positions.filter(({ terms }) => words.every((word) => terms.includes(word)));
}
