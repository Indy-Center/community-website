import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelSend } from '@indy-center/indy-larry-worker';
import type { Database } from '$lib/server/db';
import { expectNothingPrivate, seedMember, testDb } from '$lib/testing/db';
import { cmsPosition } from '$lib/testing/bookings';
import { callLoad } from '$lib/testing/site';
import { LarryChannel } from '$lib/server/larry';
import { actions, load } from './+page.server';

const vnas = vi.hoisted(() => ({ fetchControllers: vi.fn() }));
vi.mock('$lib/server/vatsim/vnasDataClient', () => vnas);

const catalogue = [cmsPosition('IND_F_APP', { radioName: 'Indianapolis Approach' })];

let db: Database;

beforeEach(async () => {
	vnas.fetchControllers.mockResolvedValue([
		{ primaryPositionId: 'vnas-IND_F_APP', vatsimData: { cid: '1000001' } }
	]);
	db = await testDb();
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Jane',
		lastName: 'Doe',
		user: { id: 'user-jane', email: 'jane@private.example.test', operatingInitials: 'JD' }
	});
	await seedMember(db, {
		cid: '1000002',
		firstName: 'Alex',
		lastName: 'Sample',
		user: { id: 'user-alex', email: 'alex@private.example.test', preferredName: 'Al Sample' }
	});
	await seedMember(db, {
		cid: '1000003',
		firstName: 'Casey',
		lastName: 'Pilot',
		onRoster: false,
		user: { id: 'user-casey', email: 'casey@private.example.test', membership: 'community' }
	});
});

function visit(cid?: string) {
	const path = cid ? `/feedback/${cid}` : '/feedback';
	return callLoad(load, {
		locals: { db, roles: [], positions: async () => catalogue },
		params: cid ? { cid } : {},
		url: new URL(path, 'https://flyindycenter.com')
	});
}

describe('/feedback', () => {
	it('lists the controllers to choose from, by display name, with what the search matches on', async () => {
		const { controllers } = await visit();

		expect(controllers).toEqual([
			{
				id: 'user-alex',
				cid: '1000002',
				name: 'Al Sample',
				vatsimName: 'Alex Sample',
				operatingInitials: null
			},
			{
				id: 'user-jane',
				cid: '1000001',
				name: 'Jane Doe',
				vatsimName: 'Jane Doe',
				operatingInitials: 'JD'
			}
		]);
	});

	it('lists a controller with VATUSA name privacy by first name and CID, never the last name', async () => {
		await seedMember(db, {
			cid: '1000004',
			firstName: 'Robin',
			lastName: 'Hiddenlast',
			namePrivacy: true,
			user: { id: 'user-robin', email: 'robin@private.example.test' }
		});

		const data = await visit();

		expect(data.controllers.find((c) => c.id === 'user-robin')).toEqual({
			id: 'user-robin',
			cid: '1000004',
			name: 'Robin 1000004',
			vatsimName: null,
			operatingInitials: null
		});
		expectNothingPrivate(data, ['Hiddenlast']);
	});

	it('pre-selects the controller a /feedback/<cid> link names', async () => {
		const { form } = await visit('1000001');

		expect(form.data.controllerId).toBe('user-jane');
	});

	it('fills in the position the linked controller is on now, and none for one offline', async () => {
		expect((await visit('1000001')).form.data.position).toBe('Indianapolis Approach');
		expect((await visit('1000002')).form.data.position).toBe('');
		expect((await visit()).onlinePositions).toEqual({ '1000001': 'Indianapolis Approach' });
	});

	it('still opens, with no position filled in, when vNAS is down', async () => {
		vnas.fetchControllers.mockRejectedValue(new Error('HTTP 504'));

		const { form } = await visit('1000001');
		expect(form.data).toMatchObject({ controllerId: 'user-jane', position: '' });
	});

	it("sends no controller's email or Connect record to a visitor", async () => {
		expectNothingPrivate(await visit());
	});
});

describe('submitting feedback', () => {
	async function submit(fields: Record<string, string>, positions = catalogue) {
		const queued: ChannelSend[] = [];
		const user = await db.query.usersTable.findFirst({
			where: (users, { eq }) => eq(users.id, 'user-casey')
		});
		await actions.default({
			request: new Request('https://flyindycenter.com/feedback', {
				method: 'POST',
				body: new URLSearchParams(fields)
			}),
			locals: { db, user, roles: [], positions: async () => positions },
			url: new URL('https://flyindycenter.com/feedback'),
			platform: { env: { LARRY: { enqueue: async (m: ChannelSend) => void queued.push(m) } } }
		} as never);
		return queued;
	}

	it('always saves new feedback for review, whatever status the form sends', async () => {
		const queued = await submit({
			controllerId: 'user-jane',
			rating: 'very_good',
			position: 'Indianapolis Approach',
			status: 'approved'
		});

		const [saved] = await db.query.feedbackTable.findMany();
		expect(saved).toMatchObject({
			controllerId: 'user-jane',
			rating: 'very_good',
			position: 'Indianapolis Approach',
			status: 'pending'
		});
		expect(queued.map((m) => m.channel)).toEqual([LarryChannel.SENIOR_STAFF_ALERTS]);
		expect(queued[0].buttons?.[0].url).toBe(`https://flyindycenter.com/admin/feedback/${saved.id}`);
	});

	it('refuses a position that is not on the list, saving and alerting nothing', async () => {
		const fields = { controllerId: 'user-jane', rating: 'good' };
		for (const position of ['', 'IND_F_APP', 'Somewhere Tower']) {
			expect(await submit({ ...fields, position })).toEqual([]);
		}
		expect(await db.query.feedbackTable.findMany()).toEqual([]);
	});

	it('takes the position as text while the CMS catalogue is unavailable', async () => {
		await submit({ controllerId: 'user-jane', rating: 'good', position: 'Indy Approach' }, []);

		const [saved] = await db.query.feedbackTable.findMany();
		expect(saved.position).toBe('Indy Approach');
	});
});
