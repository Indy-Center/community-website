import { expect, it } from 'vitest';
import { inGroups } from './inGroups';

it('cuts a list into groups, the last one shorter', () => {
	expect(inGroups([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
	expect(inGroups([1, 2], 2)).toEqual([[1, 2]]);
	expect(inGroups([], 2)).toEqual([]);
});
