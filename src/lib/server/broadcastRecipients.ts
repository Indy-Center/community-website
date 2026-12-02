import { eq } from 'drizzle-orm';
import { usersTable } from '$lib/db/schema/users';
import { vatsimControllersTable } from '$lib/db/schema/vatsimControllers';
import type { Database } from './db';

/** One controller the email worker may send a broadcast to. */
export type BroadcastRecipient = {
	cid: string;
	/** Their preferred name if they set one, else their first name. */
	firstName: string;
	email: string;
	/** ATC rating's short code, e.g. `S3`. */
	rating: string;
};

export type BroadcastRecipients = {
	recipients: BroadcastRecipient[];
	/** Everyone on the roster copy. */
	rosterSize: number;
	/** Roster members with no site account, so no email on file. */
	withoutEmail: number;
};

/**
 * Everyone on the controller roster copy with the email from their site account (from identity at
 * sign-in). Members who have never signed in have no email here; they're counted, not returned.
 */
export async function readBroadcastRecipients(db: Database): Promise<BroadcastRecipients> {
	const rows = await db
		.select({
			cid: vatsimControllersTable.cid,
			rosterFirstName: vatsimControllersTable.firstName,
			rating: vatsimControllersTable.rating,
			firstName: usersTable.firstName,
			preferredName: usersTable.preferredName,
			email: usersTable.email
		})
		.from(vatsimControllersTable)
		.leftJoin(usersTable, eq(usersTable.cid, vatsimControllersTable.cid));

	// users.cid isn't unique, so keep one account per controller
	const byCid = new Map<string, BroadcastRecipient | null>();
	for (const row of rows) {
		const email = row.email?.trim().toLowerCase();
		if (byCid.get(row.cid)) continue;
		byCid.set(
			row.cid,
			email
				? {
						cid: row.cid,
						firstName: row.preferredName?.trim() || row.firstName || row.rosterFirstName,
						email,
						rating: row.rating
					}
				: null
		);
	}

	const recipients = [...byCid.values()].filter((recipient) => recipient !== null);
	return {
		recipients,
		rosterSize: byCid.size,
		withoutEmail: byCid.size - recipients.length
	};
}
