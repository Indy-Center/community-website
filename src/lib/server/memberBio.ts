import { eq } from 'drizzle-orm';
import { usersTable } from '$lib/db/schema/users';
import type { Database } from '$lib/server/db';

/** A member's bio as they saved it on `/profile`, trimmed. */
export async function readBio(db: Database, cid: string): Promise<string | null> {
	const [user] = await db
		.select({ bio: usersTable.bio })
		.from(usersTable)
		.where(eq(usersTable.cid, cid))
		.limit(1);
	return user?.bio?.trim() || null;
}
