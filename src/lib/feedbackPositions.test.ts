import { describe, expect, it } from 'vitest';
import { cmsPosition } from '$lib/testing/bookings';
import type { VnasController } from '$lib/types/vnas';
import {
	feedbackPositions,
	onlineFeedbackPositions,
	searchFeedbackPositions
} from './feedbackPositions';

const catalogue = [
	cmsPosition('IND_E_APP', { radioName: 'Indianapolis Approach', frequency: 124950000 }),
	cmsPosition('IND_F_APP', { radioName: 'Indianapolis Approach', frequency: 119300000 }),
	cmsPosition('IND_83_CTR', { radioName: 'Indy Center' }),
	cmsPosition('CMH_E_TWR', { radioName: 'Columbus Tower' }),
	cmsPosition('BAK_TWR', { radioName: 'Columbus Tower' }),
	cmsPosition('IND_EM_CTR', { radioName: 'Indianapolis Center' }),
	cmsPosition('ZID_TMU', { radioName: 'ZID TMU' }),
	cmsPosition('IND_OLD_TWR', { radioName: 'Old Tower', retired: true })
];
const positions = feedbackPositions(catalogue);
const search = (query: string) => searchFeedbackPositions(positions, query).map((p) => p.radioName);

describe('the positions on the feedback form', () => {
	it('lists each radio name once, and only what pilots talk to', () => {
		expect(positions.map((p) => p.radioName)).toEqual([
			'Columbus Tower',
			'Indianapolis Approach',
			'Indy Center'
		]);
	});

	it.each(['indy app', 'Indianapolis Approach', 'IND_F_APP', 'KIND app', '119.30'])(
		'finds Indianapolis Approach by "%s"',
		(query) => expect(search(query)).toEqual(['Indianapolis Approach'])
	);

	it('gives the position each controller online is on, leaving out any the form does not list', () => {
		const online = (cid: string, primaryPositionId: string) =>
			({ primaryPositionId, vatsimData: { cid } }) as VnasController;
		const controllers = [
			online('1000001', 'vnas-IND_F_APP'),
			online('1000002', 'vnas-ZID_TMU'),
			online('1000003', 'vnas-unknown')
		];
		expect(onlineFeedbackPositions(controllers, catalogue)).toEqual({
			'1000001': 'Indianapolis Approach'
		});
	});

	it('lists everything before anything is typed, and nothing for no match', () => {
		expect(search(' ')).toHaveLength(3);
		expect(search('chicago')).toEqual([]);
	});
});
