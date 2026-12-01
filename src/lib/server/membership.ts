import type { User } from '$lib/db/schema/users';
import { and, eq, inArray, isNotNull, not, notInArray } from 'drizzle-orm';
import type { Database } from './db';
import { vatsimControllersTable, type VatsimController } from '$lib/db/schema/vatsimControllers';
import { usersTable } from '$lib/db/schema/users';
import { userRolesTable } from '$lib/db/schema/roles';
import { Role } from '$lib/utils/permissions';
import { DiscordChannel, sendDiscordEmbed } from './discord';
import { logger } from './logger';
import { BANNED_TWO_LETTER_COMBINATIONS } from '$lib/config';
import { env } from '$env/dynamic/private';
import { writeOperatingInitials } from './identity';

// These roles are given based off VATUSA membership and can be removed
// when the user falls off the roster.
const VATUSA_ROLES_TO_MEMBERSHIP_ROLES = {
	EC: [Role.CAN_MANAGE_EVENTS],
	WM: [Role.ADMIN],
	ATM: [Role.ADMIN],
	DATM: [Role.ADMIN],
	TA: [Role.ADMIN]
};

const VATUSA_MANAGED_MEMBERSHIP_ROLES = Object.values(VATUSA_ROLES_TO_MEMBERSHIP_ROLES).flat();

/**
 * Looks at the user's information to determine the status of their membership.
 *
 * @param db handle to the D1 Database
 * @param user the user to process membership sync on
 */
// Runs for every controller on each bulk sync, so it logs only what changes: a line per member
// would overrun the Worker's per-request log limit and drop the lines after it.
export async function syncUserMembership(db: Database, user: User) {
	// Check to see if they're on the roster. This may not be 100% accurate if the roster
	// hasn't been ingested recently.
	const controller = await db.query.vatsimControllersTable.findFirst({
		where: eq(vatsimControllersTable.cid, user.cid)
	});

	if (controller && user.membership !== 'controller') {
		logger.info(`User ${user.id} is now a controller.`);
		// Update Their Status
		await db.update(usersTable).set({ membership: 'controller' }).where(eq(usersTable.id, user.id));

		// Do new controller processing
		await processNewController(db, user, controller);
	} else if (!controller && user.membership === 'controller') {
		logger.info(`User ${user.id} is no longer a controller.`);
		// Do leaving controller processing
		await processLeavingController(db, user);
	} else if (controller && user.membership === 'controller') {
		// A controller left without initials (a refused write, or no free pair) is tried again
		if (!user.operatingInitials) {
			await retryOperatingInitials(db, user);
		}
		await grantRoles(db, user, controller);
	}
}

async function processLeavingController(db: Database, user: User) {
	logger.info(
		`Processing leaving controller ${user.id} (${user.cid} -> ${user.firstName} ${user.lastName})`
	);

	await grantRoles(db, user, null);

	await sendDiscordEmbed(DiscordChannel.SENIOR_STAFF_ALERTS, {
		title: 'Controller Membership',
		description: `User ${user.firstName} ${user.lastName} (${user.cid}) is no longer a controller`,
		color: 0xff0000,
		fields: [],
		footer: { text: null },
		timestamp: new Date().toISOString()
	});

	await db.update(usersTable).set({ membership: 'community' }).where(eq(usersTable.id, user.id));
}

async function processNewController(db: Database, user: User, controller: VatsimController) {
	logger.info(
		`Processing new controller ${user.id} (${user.cid} -> ${user.firstName} ${user.lastName})`
	);

	const operatingInitials = await grantOperatingInitials(db, user);

	await grantRoles(db, user, controller);

	await sendDiscordEmbed(DiscordChannel.SENIOR_STAFF_ALERTS, {
		title: 'Controller Membership',
		description: `User ${user.firstName} ${user.lastName} (${user.cid}) is now a controller`,
		color: 0x00ff00,
		fields: [
			operatingInitials
				? {
						name: 'Operating Initials',
						value: operatingInitials,
						inline: true
					}
				: null
		].filter((field) => field !== null),
		footer: { text: null },
		timestamp: new Date().toISOString()
	});

	logger.info(
		`Processing new controller ${user.id} (${user.cid} -> ${user.firstName} ${user.lastName}) complete.`
	);
}

/**
 * Operating Initials are calculated using the following process:
 * - First Initial of First Name + First Initial of Last Name
 * - If there is a conflict, Second Initial of First Name + Second Initial of Last Name
 * - If there is a conflict, Third Initial of First Name + Third Initial of Last Name
 * - and so on. If fail, set to null.
 */
async function grantOperatingInitials(db: Database, user: User) {
	// Check if user already has operating initials
	if (user.operatingInitials) {
		logger.info(
			`User ${user.id} (${user.cid} -> ${user.firstName} ${user.lastName}) already has operating initials: ${user.operatingInitials})`
		);
		return user.operatingInitials;
	}

	const initials = await findFreeInitials(db, user);
	if (initials) {
		return writeOperatingInitialsFor(db, user, initials);
	}

	await db.update(usersTable).set({ operatingInitials: null }).where(eq(usersTable.id, user.id));
	logger.info(
		`No operating initials found for ${user.id} (${user.cid} -> ${user.firstName} ${user.lastName})`
	);
	return null;
}

/**
 * Tries again for a controller the sync found without initials. The row is read again first, so a
 * `user` that is out of date never replaces initials the row holds. Finding no free pair writes
 * and logs nothing (the row is already null); this runs for every such controller on each sync.
 */
async function retryOperatingInitials(db: Database, user: User) {
	const current = await db.query.usersTable.findFirst({
		where: eq(usersTable.id, user.id),
		columns: { operatingInitials: true }
	});
	if (!current || current.operatingInitials) {
		return;
	}

	const initials = await findFreeInitials(db, user);
	if (initials) {
		await writeOperatingInitialsFor(db, user, initials);
	}
}

async function findFreeInitials(db: Database, user: User) {
	const existingInitials = (
		await db.query.usersTable.findMany({
			where: isNotNull(usersTable.operatingInitials),
			columns: {
				operatingInitials: true
			}
		})
	)
		.map((user) => user.operatingInitials!)
		.concat(BANNED_TWO_LETTER_COMBINATIONS);

	// Identity takes two letters A to Z, so a pair with an accent or punctuation is never offered
	const combinations = generateOperatingInitialCombinations(user.firstName, user.lastName);
	return (
		combinations.find(
			(combination) => /^[A-Z]{2}$/.test(combination) && !existingInitials.includes(combination)
		) ?? null
	);
}

async function writeOperatingInitialsFor(db: Database, user: User, initials: string) {
	// Identity first: the local row only follows what identity accepted
	try {
		await writeOperatingInitials(env, user.cid, initials);
	} catch (error) {
		logger.error(
			`Could not write operating initials ${initials} to identity for ${user.id} (${user.cid})`,
			error
		);
		return null;
	}
	await db
		.update(usersTable)
		.set({ operatingInitials: initials })
		.where(eq(usersTable.id, user.id));
	logger.info(
		`Granted operating initials ${initials} for ${user.id} (${user.cid} -> ${user.firstName} ${user.lastName})`
	);
	return initials;
}

async function grantRoles(db: Database, user: User, controller: VatsimController | null) {
	// Remove any of the VATUSA Roles that might already exist for the user
	await db
		.delete(userRolesTable)
		.where(
			and(
				eq(userRolesTable.userId, user.id),
				inArray(userRolesTable.role, VATUSA_MANAGED_MEMBERSHIP_ROLES)
			)
		);

	// If no controller is found, don't grant any roles
	if (!controller) {
		logger.info(
			`No controller found for ${user.id} (${user.cid} -> ${user.firstName} ${user.lastName})`
		);

		return;
	}

	// The user's VATUSA roles at this facility; the training app sends no others
	const vatsimRoles = controller.roles;

	// Now build a set of roles to apply to the user
	const rolesToApply = Array.from(
		new Set(
			vatsimRoles.flatMap((role) => {
				if (Object.keys(VATUSA_ROLES_TO_MEMBERSHIP_ROLES).includes(role)) {
					return VATUSA_ROLES_TO_MEMBERSHIP_ROLES[
						role as keyof typeof VATUSA_ROLES_TO_MEMBERSHIP_ROLES
					].map((role) => role);
				}
				return [];
			})
		)
	);

	// Apply the roles to the user
	if (rolesToApply.length > 0) {
		await db
			.insert(userRolesTable)
			.values(rolesToApply.map((role) => ({ userId: user.id, role: role })));
	}

	return rolesToApply;
}

export async function syncMemberships(db: Database) {
	logger.info('Starting bulk membership sync...');

	// Demote controllers not in vatsim controllers table
	const demotedResult = await db
		.update(usersTable)
		.set({ membership: 'community' })
		.where(
			and(
				eq(usersTable.membership, 'controller'),
				notInArray(
					usersTable.cid,
					db.select({ cid: vatsimControllersTable.cid }).from(vatsimControllersTable)
				)
			)
		)
		.returning();

	logger.info(`Demoted ${demotedResult.length} users from controller to community`);

	// Do leaving controller processing
	for (const user of demotedResult) {
		await processLeavingController(db, user);
	}

	// Get and promote community members who should be controllers
	const usersToPromote = await db
		.select({ id: usersTable.id, cid: usersTable.cid })
		.from(usersTable)
		.innerJoin(vatsimControllersTable, eq(usersTable.cid, vatsimControllersTable.cid))
		.where(not(eq(usersTable.membership, 'controller')));

	for (const user of usersToPromote) {
		logger.debug('Promoting user to controller', { userId: user.id, cid: user.cid });

		const [updatedUser] = await db
			.update(usersTable)
			.set({ membership: 'controller' })
			.where(eq(usersTable.id, user.id))
			.returning();

		const controller = await db.query.vatsimControllersTable.findFirst({
			where: eq(vatsimControllersTable.cid, user.cid)
		});

		if (controller) {
			await processNewController(db, updatedUser, controller);
		}
	}

	logger.info(`Promoted ${usersToPromote.length} users from community to controller`);

	// Now do role sync for all controllers
	const usersToSync = await db.query.usersTable.findMany({
		where: eq(usersTable.membership, 'controller')
	});

	for (const user of usersToSync) {
		await syncUserMembership(db, user);
	}
	logger.info(`Bulk membership sync complete: ${usersToSync.length} controllers synced`);
}

function generateOperatingInitialCombinations(firstName: string, lastName: string) {
	const combinations = [
		...generatePyramidCombinations(lastName),
		...generatePyramidCombinations(firstName),
		...generateAlphabeticalCombinations(lastName),
		...generateAlphabeticalCombinations(firstName)
	];

	return combinations;
}

function generatePyramidCombinations(input: string) {
	const pyramid = [];
	for (let i = input.length - 1; i > 0; i--) {
		const combo = input[0] + input[i];
		pyramid.push(combo.toUpperCase());
	}

	return pyramid;
}

function generateAlphabeticalCombinations(input: string) {
	const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

	return generatePyramidCombinations(input[0] + ALPHABET);
}
