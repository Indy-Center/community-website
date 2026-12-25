import { beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { eventPositionsTable, eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { resyncEvent } from '$lib/server/eventBookings';
import { cmsPosition, stubBookingsClient } from '$lib/testing/bookings';
import { expectNothingPrivate, seedMember, testDb } from '$lib/testing/db';
import { callLoad } from '$lib/testing/site';
import { Role } from '$lib/utils/permissions';
import { actions as editActions } from '../edit/+page.server';
import { actions as eventActions, load as loadEvent } from '../+page.server';
import { actions, load } from './+page.server';

vi.mock('$lib/server/vatsim/vnasDataClient.js', () => ({
	fetchArtccInformation: async () => ({
		facility: {
			id: 'ZID',
			childFacilities: [],
			positions: [
				{ id: 'vnas-IND_CTR', callsign: 'IND_CTR' },
				{ id: 'vnas-IND_APP', callsign: 'IND_APP' }
			]
		}
	})
}));
vi.mock('$lib/server/vatsim/vatsimDataClient', () => ({ fetchEvents: async () => [] }));

const CTR = 'vnas-IND_CTR';
const APP = 'vnas-IND_APP';
const HOUR = 3600000;
const START = Math.floor(Date.now() / 1000) * 1000 + 48 * HOUR;

let db: Database;
let bookings: ReturnType<typeof stubBookingsClient>;

async function addEvent(id: string, startsIn = 0) {
	await db.insert(eventsTable).values({
		id,
		name: `Event ${id}`,
		type: 'home',
		rosterType: 'open',
		description: 'A made-up event.',
		startTime: new Date(START + startsIn * HOUR),
		endTime: new Date(START + (startsIn + 3) * HOUR),
		isPublished: true,
		isRosterPublished: true
	});
	for (const position of [CTR, APP]) {
		await db.insert(eventPositionsTable).values({ eventId: id, position, userId: null });
	}
}

const person = (n: number, firstName: string, extra: object = {}) =>
	seedMember(db, {
		cid: `100000${n}`,
		firstName,
		lastName: 'Sample',
		user: { id: `user-${firstName.toLowerCase()}`, email: `${n}@private.example.test` },
		...extra
	});

beforeEach(async () => {
	db = await testDb();
	bookings = stubBookingsClient();
	const center = { certification: 'E-RC', endorsements: ['T2-CTR'] };
	await person(1, 'Mentor', { roles: ['MTR'], ...center });
	await person(2, 'Instructor', { roles: ['INS'], ...center });
	await person(3, 'Student', { certification: 'T-RC' });
	await person(4, 'Trainee', { certification: 'A-LC' });
	await person(5, 'Center', center);
	await person(6, 'Guest', { onRoster: false });
	await addEvent('a');
});

/** A request by an event manager; `by` is their first name and CID digit. */
const request = (event: string, fields: Record<string, string>, by: [string, number]) => ({
	params: { id: event },
	url: new URL(`https://site.example.test/events/${event}/positions`),
	depends: () => {},
	locals: {
		db,
		bookings,
		roles: [Role.CAN_MANAGE_EVENTS],
		user: { id: `user-${by[0]}`, cid: `100000${by[1]}`, membership: 'controller' },
		session: { userId: `user-${by[0]}` },
		positions: async () => [cmsPosition('IND_CTR'), cmsPosition('IND_APP')]
	},
	request: new Request('https://site.example.test', {
		method: 'POST',
		body: new URLSearchParams(fields)
	})
});
const MENTOR: [string, number] = ['mentor', 1];
const MANAGER: [string, number] = ['center', 5];

const assign = (
	userId: string,
	monitorUserId = '',
	{ event = 'a', position = CTR, by = MENTOR } = {}
) =>
	actions.updateAssignment(
		request(event, { positionId: position, userId, monitorUserId }, by) as never
	);
const holder = async (event = 'a', position = CTR) => {
	const row = await db.query.eventPositionsTable.findFirst({
		where: and(eq(eventPositionsTable.eventId, event), eq(eventPositionsTable.position, position))
	});
	return [row?.userId, row?.monitorUserId];
};
const refusal = (status: number, error: RegExp) => ({
	status,
	data: { error: expect.stringMatching(error) }
});

describe('scheduling a student on an event position', () => {
	it('books them as training, with someone other than the scheduler monitoring', async () => {
		expect(await assign('user-student', 'user-instructor')).toEqual({ success: true });

		expect(await holder()).toEqual(['user-student', 'user-instructor']);
		expect(bookings.createBooking).toHaveBeenCalledWith(
			expect.objectContaining({ callsign: 'IND_CTR', cid: 1000003, type: 'training' })
		);
	});

	it('books a certified controller as an event, whatever monitor is sent', async () => {
		await assign('user-center', 'user-instructor', { by: MANAGER });

		expect(await holder()).toEqual(['user-center', null]);
		expect(bookings.createBooking).toHaveBeenCalledWith(expect.objectContaining({ type: 'event' }));
	});

	it('is only for mentors and instructors', async () => {
		const result = await assign('user-student', 'user-instructor', { by: MANAGER });

		expect(result).toMatchObject(refusal(403, /Only a mentor or instructor/));
		expect(await holder()).toEqual([null, null]);
		expect(bookings.createBooking).not.toHaveBeenCalled();
	});

	it.each([
		['no monitor', 'user-student', '', /Choose who monitors/],
		['themselves as monitor', 'user-student', 'user-student', /monitor themselves/],
		['a monitor who is no mentor', 'user-student', 'user-center', /must be a mentor/],
		['a student who is not on the roster', 'user-guest', 'user-instructor', /aren't on the roster/]
	])('is refused with %s', async (_, userId, monitor, error) => {
		expect(await assign(userId, monitor)).toMatchObject(refusal(400, error));
		expect(await holder()).toEqual([null, null]);
	});

	it('asks for a monitor when none is chosen', async () => {
		expect(await assign('user-student')).toMatchObject({ data: { needsMonitor: true } });
	});

	it('is refused while certifications cannot be read', async () => {
		const event = request('a', { positionId: CTR, userId: 'user-student' }, MENTOR);
		event.locals.positions = async () => [];

		expect(await actions.updateAssignment(event as never)).toMatchObject({ status: 503 });
	});

	it('gives a monitor one student at a time, across overlapping events', async () => {
		await addEvent('overlapping', 2);
		await addEvent('back-to-back', 3);
		await assign('user-student', 'user-instructor');

		const second = (event: string, position: string) =>
			assign('user-trainee', 'user-instructor', { event, position });
		expect(await second('a', APP)).toMatchObject(refusal(409, /already has a student/));
		expect(await second('overlapping', CTR)).toMatchObject(refusal(409, /already has a student/));
		expect(await second('back-to-back', CTR)).toEqual({ success: true });

		// Another monitor is free
		expect(await assign('user-trainee', 'user-mentor', { position: APP })).toEqual({
			success: true
		});
	});

	it('changes the monitor without rebooking, and frees the old one', async () => {
		await assign('user-student', 'user-instructor');
		await assign('user-student', 'user-mentor');

		expect(await holder()).toEqual(['user-student', 'user-mentor']);
		expect(bookings.createBooking).toHaveBeenCalledTimes(1);
		expect(await assign('user-trainee', 'user-instructor', { position: APP })).toEqual({
			success: true
		});
	});

	it('frees the monitor when the student leaves, by any route', async () => {
		await assign('user-student', 'user-instructor');
		await assign('', '', { by: MANAGER });
		expect(await holder()).toEqual([null, null]);

		await assign('user-student', 'user-instructor');
		await eventActions.unassignFromPosition(
			request('a', { position: CTR }, ['student', 3]) as never
		);
		expect(await holder()).toEqual([null, null]);
	});

	it('stays training when the event is resynced', async () => {
		await assign('user-student', 'user-instructor');
		bookings.createBooking.mockClear();
		const event = await db.query.eventsTable.findFirst();

		expect(await resyncEvent(bookings, db, event!)).toMatchObject({ booked: 1, failed: 0 });
		expect(bookings.createBooking).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'training' })
		);
	});
});

describe("moving an event's hours", () => {
	const move = (startsIn: number) =>
		editActions.default(
			request(
				'later',
				{
					name: 'Event later',
					type: 'home',
					rosterType: 'open',
					description: 'A made-up event.',
					bannerUrl: '',
					startTime: new Date(START + startsIn * HOUR).toISOString(),
					endTime: new Date(START + (startsIn + 3) * HOUR).toISOString()
				},
				MANAGER
			) as never
		);

	it("is refused when it would give a monitor two students at once, and isn't otherwise", async () => {
		await addEvent('later', 10);
		await assign('user-student', 'user-instructor');
		await assign('user-trainee', 'user-instructor', { event: 'later' });

		const result = (await move(1)) as unknown as {
			status: number;
			data: { form: { errors: { startTime: string[] } } };
		};
		expect(result.status).toBe(400);
		expect(result.data.form.errors.startTime[0]).toContain('Instructor Sample is monitoring');

		await expect(move(5)).rejects.toMatchObject({ status: 302 });
	});
});

describe('what pages show', () => {
	it('tells the roster page who can monitor, and whether this manager can schedule', async () => {
		const seenBy = async (by: [string, number]) =>
			(await callLoad(load, request('a', {}, by))) as {
				mentors: unknown;
				canScheduleTraining: boolean;
			};
		const page = await seenBy(MENTOR);

		expect(page.mentors).toEqual([
			{ id: 'user-instructor', name: 'Instructor Sample' },
			{ id: 'user-mentor', name: 'Mentor Sample' }
		]);
		expect(page.canScheduleTraining).toBe(true);
		expect((await seenBy(MANAGER)).canScheduleTraining).toBe(false);
	});

	it("shows visitors the monitor's name, and nothing private", async () => {
		await assign('user-student', 'user-instructor');
		const visit = { ...request('a', {}, MANAGER) };
		const page = (await callLoad(loadEvent, {
			...visit,
			locals: { ...visit.locals, roles: [], user: null, session: null }
		})) as { event: { positions: { position: string; monitor: unknown }[] } };

		expect(page.event.positions.find(({ position }) => position === CTR)?.monitor).toMatchObject({
			name: 'Instructor Sample'
		});
		expectNothingPrivate(page.event);
	});
});
