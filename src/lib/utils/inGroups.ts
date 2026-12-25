/**
 * A list cut into groups of at most `size`. D1 takes at most 100 values a query, so a list that can
 * grow past that, such as everyone with a booking, is read or written a group at a time.
 */
export const inGroups = <T>(items: T[], size: number): T[][] =>
	Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
		items.slice(i * size, (i + 1) * size)
	);
