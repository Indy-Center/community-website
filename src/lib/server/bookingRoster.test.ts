import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '$lib/server/db';
import { stubBookingsClient } from '$lib/testing/bookings';
import { seedMember, testDb } from '$lib/testing/db';
import { syncBookingSystem } from './bookingRoster';

const vatusa = vi.hoisted(() => ({ home: vi.fn() }));
vi.mock('$lib/server/vatsim/vatusaDataClient', () => ({ fetchRoster: vatusa.home }));

const RESTRICTION = 'restriction-1';
const S_LC = 'restriction-40';
const t2Only = { t2: RESTRICTION };
let db: Database;

// Every member here is made up; the repository is public.
beforeEach(async () => {
	db = await testDb();
	vatusa.home.mockReset().mockResolvedValue([{ cid: 1000001 }]);
	// A home controller holding T2, and a visiting mentor without it
	await seedMember(db, {
		cid: '1000001',
		firstName: 'Pat',
		lastName: 'Example',
		rating: 'C1',
		endorsements: ['T2-CTR']
	});
	await seedMember(db, {
		cid: '1000002',
		firstName: 'Robin',
		lastName: 'Sample',
		rating: 'S3',
		roles: ['MTR']
	});
});

const inSync = [
	{ cid: 1000001, rating: 5, role: 'member' as const, isHome: true, isMentor: false },
	{ cid: 1000002, rating: 4, role: 'member' as const, isHome: false, isMentor: true }
];

describe('syncBookingSystem roster', () => {
	it('sends every rostered controller, home and visiting, with every field', async () => {
		const client = stubBookingsClient();

		await syncBookingSystem(client, db, t2Only);

		expect(vatusa.home).toHaveBeenCalledWith('home');
		expect(client.replaceMembers).toHaveBeenCalledWith(inSync);
	});

	it('writes nothing when the booking system already matches', async () => {
		const client = stubBookingsClient({
			members: inSync,
			endorsements: [{ id: 'e1', cid: 1000001 }]
		});

		await syncBookingSystem(client, db, t2Only);

		expect(client.replaceMembers).not.toHaveBeenCalled();
		expect(client.grantEndorsement).not.toHaveBeenCalled();
		expect(client.revokeEndorsement).not.toHaveBeenCalled();
	});

	it('leaves the roster alone when VATUSA cannot say who is home, so nobody turns visiting', async () => {
		vatusa.home.mockRejectedValue(new Error('VATUSA down'));
		const client = stubBookingsClient();

		await syncBookingSystem(client, db, t2Only);

		expect(client.replaceMembers).not.toHaveBeenCalled();
		// T2 doesn't depend on VATUSA
		expect(client.grantEndorsement).toHaveBeenCalledWith(RESTRICTION, 1000001);
	});

	it('reports, rather than throws, a refused roster', async () => {
		const client = stubBookingsClient();
		client.replaceMembers.mockRejectedValue(new Error('The booking system answered 503'));

		await expect(syncBookingSystem(client, db, t2Only)).resolves.toContainEqual({
			what: 'Update the booking system roster',
			message: 'The booking system answered 503'
		});
	});

	it('does nothing without the booking system', async () => {
		await expect(syncBookingSystem(undefined, db, t2Only)).resolves.toEqual([]);
		expect(vatusa.home).not.toHaveBeenCalled();
	});
});

describe('syncBookingSystem T2', () => {
	it('grants T2-CTR holders and revokes everyone else, after the roster', async () => {
		const client = stubBookingsClient({
			endorsements: [{ id: 'e9', cid: 1000002 }]
		});

		await syncBookingSystem(client, db, t2Only);

		expect(client.listEndorsements).toHaveBeenCalledWith(RESTRICTION);
		expect(client.grantEndorsement).toHaveBeenCalledWith(RESTRICTION, 1000001);
		expect(client.revokeEndorsement).toHaveBeenCalledWith(RESTRICTION, 'e9');
		expect(client.replaceMembers.mock.invocationCallOrder[0]).toBeLessThan(
			client.grantEndorsement.mock.invocationCallOrder[0]
		);
	});

	it('is off without the restriction ID setting', async () => {
		const client = stubBookingsClient();

		await syncBookingSystem(client, db, {});

		expect(client.listEndorsements).not.toHaveBeenCalled();
		expect(client.grantEndorsement).not.toHaveBeenCalled();
		expect(client.replaceMembers).toHaveBeenCalled();
	});

	it('changes nothing when the endorsements cannot be read, as for a wrong restriction ID', async () => {
		const client = stubBookingsClient();
		client.listEndorsements.mockRejectedValue(new Error('no restriction restriction-1'));

		await syncBookingSystem(client, db, t2Only);

		expect(client.grantEndorsement).not.toHaveBeenCalled();
		expect(client.revokeEndorsement).not.toHaveBeenCalled();
	});

	it('carries on past a failed grant', async () => {
		await seedMember(db, {
			cid: '1000003',
			firstName: 'Casey',
			lastName: 'Third',
			endorsements: ['T2-CTR']
		});
		const client = stubBookingsClient();
		client.grantEndorsement.mockRejectedValueOnce(new Error('refused'));

		await syncBookingSystem(client, db, t2Only);

		expect(client.grantEndorsement).toHaveBeenCalledTimes(2);
	});
});

describe('syncBookingSystem S-LC', () => {
	beforeEach(async () => {
		// An S1 with S-LC, and an S2 with A-LC instead
		await seedMember(db, {
			cid: '1000003',
			firstName: 'Casey',
			lastName: 'Tower',
			rating: 'S1',
			endorsements: ['S-LC']
		});
		await seedMember(db, {
			cid: '1000004',
			firstName: 'Drew',
			lastName: 'Local',
			rating: 'S2',
			certification: 'A-LC'
		});
	});

	it('grants S-LC holders only, and revokes everyone else', async () => {
		const client = stubBookingsClient();
		client.listEndorsements.mockImplementation(async (id: string) =>
			id === S_LC
				? [
						{ id: 'e5', cid: 1000002 },
						{ id: 'e6', cid: 1000004 }
					]
				: []
		);

		await syncBookingSystem(client, db, { simpleLocal: S_LC });

		expect(client.listEndorsements).toHaveBeenCalledWith(S_LC);
		expect(client.grantEndorsement.mock.calls).toEqual([[S_LC, 1000003]]);
		// The A-LC holder has no S-LC endorsement on the roster, so theirs goes too
		expect(client.revokeEndorsement.mock.calls).toEqual([
			[S_LC, 'e5'],
			[S_LC, 'e6']
		]);
	});

	it('keeps T2 and S-LC apart when both are set', async () => {
		const client = stubBookingsClient();

		await syncBookingSystem(client, db, { t2: RESTRICTION, simpleLocal: S_LC });

		expect(client.grantEndorsement.mock.calls).toEqual([
			[RESTRICTION, 1000001],
			[S_LC, 1000003]
		]);
	});

	it('still syncs T2 when the S-LC endorsements cannot be read', async () => {
		const client = stubBookingsClient();
		client.listEndorsements.mockImplementation(async (id: string) => {
			if (id === S_LC) throw new Error('no restriction');
			return [];
		});

		await syncBookingSystem(client, db, { t2: RESTRICTION, simpleLocal: S_LC });

		expect(client.grantEndorsement.mock.calls).toEqual([[RESTRICTION, 1000001]]);
	});
});

describe('syncBookingSystem problems', () => {
	it('reports each refused grant with its CID and reason, and a failed read', async () => {
		const client = stubBookingsClient();
		client.listEndorsements.mockImplementation(async (id: string) => {
			if (id === S_LC) throw new Error('The booking system answered 403: Forbidden');
			return [];
		});
		client.grantEndorsement.mockRejectedValue(new Error('CID is not on your roster'));

		const problems = await syncBookingSystem(client, db, { t2: RESTRICTION, simpleLocal: S_LC });

		expect(problems).toEqual([
			{
				what: `Read the S-LC endorsements (restriction ${S_LC})`,
				message: 'The booking system answered 403: Forbidden'
			},
			{ what: 'Grant T2', cid: 1000001, message: 'CID is not on your roster' }
		]);
	});

	it('reports nothing when everything goes through', async () => {
		const client = stubBookingsClient({
			members: inSync,
			endorsements: [{ id: 'e1', cid: 1000001 }]
		});

		expect(await syncBookingSystem(client, db, t2Only)).toEqual([]);
	});
});
