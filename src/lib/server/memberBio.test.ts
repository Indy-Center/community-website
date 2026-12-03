import { describe, expect, it } from 'vitest';
import { seedMember, testDb } from '$lib/testing/db';
import { readBio } from './memberBio';

// Every member here is made up; the repository is public.
const member = { cid: '1000001', firstName: 'Casey', lastName: 'Example' };
const account = { id: 'user-1', email: 'casey@example.com' };

describe('readBio', () => {
	it("gives a member's bio, trimmed", async () => {
		const db = await testDb();
		await seedMember(db, {
			...member,
			user: { ...account, bio: '  Teaches ground and tower.\n' }
		});

		expect(await readBio(db, '1000001')).toBe('Teaches ground and tower.');
	});

	it('gives null for a member who has written no bio', async () => {
		const db = await testDb();
		await seedMember(db, { ...member, user: account });

		expect(await readBio(db, '1000001')).toBeNull();
	});

	it('gives null for a bio of only spaces', async () => {
		const db = await testDb();
		await seedMember(db, { ...member, user: { ...account, bio: ' \n\t ' } });

		expect(await readBio(db, '1000001')).toBeNull();
	});

	it('gives null for a CID with no site account', async () => {
		const db = await testDb();
		await seedMember(db, { ...member, user: { ...account, bio: 'Teaches ground.' } });

		expect(await readBio(db, '1000002')).toBeNull();
	});
});
