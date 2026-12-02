import { beforeEach, describe, expect, it } from 'vitest';
import { usersTable } from '$lib/db/schema/users';
import type { Database } from '$lib/server/db';
import { seedMember, testDb } from '$lib/testing/db';
import { readBroadcastRecipients } from './broadcastRecipients';

let db: Database;

beforeEach(async () => {
	db = await testDb();
});

describe('readBroadcastRecipients', () => {
	it('returns roster members with a site account and counts the ones without', async () => {
		await seedMember(db, {
			cid: '1000001',
			firstName: 'Alex',
			lastName: 'Sample',
			rating: 'S3',
			user: { id: 'user-1', email: 'alex@example.test' }
		});
		await seedMember(db, { cid: '1000002', firstName: 'Blair', lastName: 'Example' });

		expect(await readBroadcastRecipients(db)).toEqual({
			recipients: [{ cid: '1000001', firstName: 'Alex', email: 'alex@example.test', rating: 'S3' }],
			rosterSize: 2,
			withoutEmail: 1
		});
	});

	it('leaves out site accounts that are not on the roster', async () => {
		await seedMember(db, {
			cid: '1000003',
			firstName: 'Casey',
			lastName: 'Visitor',
			onRoster: false,
			user: { id: 'user-3', email: 'casey@example.test', membership: 'community' }
		});

		expect(await readBroadcastRecipients(db)).toEqual({
			recipients: [],
			rosterSize: 0,
			withoutEmail: 0
		});
	});

	it('uses the preferred name and a normalised email', async () => {
		await seedMember(db, {
			cid: '1000004',
			firstName: 'Dana',
			lastName: 'Sample',
			user: { id: 'user-4', email: '  Dana@Example.TEST ', preferredName: 'Dee' }
		});

		const { recipients } = await readBroadcastRecipients(db);
		expect(recipients).toEqual([
			{ cid: '1000004', firstName: 'Dee', email: 'dana@example.test', rating: 'S2' }
		]);
	});

	it('returns a controller with two site accounts once', async () => {
		await seedMember(db, {
			cid: '1000005',
			firstName: 'Emery',
			lastName: 'Sample',
			user: { id: 'user-5', email: 'emery@example.test' }
		});
		const [account] = await db.select().from(usersTable);
		await db.insert(usersTable).values({ ...account, id: 'user-5b' });

		const result = await readBroadcastRecipients(db);
		expect(result.recipients).toHaveLength(1);
		expect(result.rosterSize).toBe(1);
		expect(result.withoutEmail).toBe(0);
	});
});
