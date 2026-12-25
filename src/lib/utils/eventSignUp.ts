import type { CmsPosition } from '$lib/types/bookings';
import { meetsRequirements, withSopRequirements } from '$lib/utils/bookings';

/** What a controller holds, from the roster copy; null for anyone not on the roster. */
export type Held = { certification: string | null; endorsements: string[] } | null;

/** Whether someone may ask for event positions at all: a rostered controller holding any credential. */
export const canWorkEvents = (
	membership: string | undefined,
	held: Held
): held is NonNullable<Held> =>
	membership === 'controller' && !!held && (!!held.certification || held.endorsements.length > 0);

/**
 * The vNAS IDs of the positions these credentials cover, by the same rules as /bookings. Event
 * positions are stored by vNAS ID, which is the catalogue's own. A position the catalogue lacks
 * isn't covered, since what it requires is unknown.
 */
export const certifiedPositionIds = (catalogue: CmsPosition[], held: NonNullable<Held>) =>
	withSopRequirements(catalogue)
		.filter((position) => meetsRequirements(position, held.certification, held.endorsements))
		.map((position) => position.id);
