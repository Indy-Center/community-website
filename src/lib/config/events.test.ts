import { describe, expect, it } from 'vitest';
import { longEventHours } from './events';

describe('longEventHours', () => {
	const start = '2026-12-05T00:00:00.000Z';

	it.each([
		['18 hours', '2026-12-05T18:00:00.000Z', null],
		['20 and a half hours', '2026-12-05T20:30:00.000Z', 20],
		['no end yet', '', null],
		['an end that is not a time', 'soon', null]
	])('takes dates or their text: %s', (_, end, hours) => {
		expect(longEventHours(start, end)).toBe(hours);
		expect(longEventHours(new Date(start), end ? new Date(end) : null)).toBe(hours);
	});
});
