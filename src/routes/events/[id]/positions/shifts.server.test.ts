import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { eventPositionsTable, eventsTable } from '$lib/db/schema/events';
import type { Database } from '$lib/server/db';
import { eventBookingId, readBookingProblems, resyncEvent } from '$lib/server/eventBookings';
import { cmsPosition, stubBookingsClient } from '$lib/testing/bookings';
import { seedMember, testDb } from '$lib/testing/db';
import { callLoad } from '$lib/testing/site';
import { formatBookingTime } from '$lib/utils/bookings';
import { Role } from '$lib/utils/permissions';
import { actions as editActions } from '../edit/+page.server';
import { actions as eventActions } from '../+page.server';
import { actions, load } from './+page.server';

vi.mock('$lib/server/vatsim/vnasDataClient.js', () => ({
	fetchArtccInformation: async () => ({
		facility: {
			id: 'ZID',
			childFacilities: [],
			positions: [
				{ id: 'vnas-IND_APP', callsign: 'IND_APP' },
				{ id: 'vnas-CVG_APP', callsign: 'CVG_APP' }
			]
		}
	})
}));
vi.mock('$lib/server/vatsim/vatsimDataClient', () => ({ fetchEvents: async () => [] }));

const IND = 'vnas-IND_APP';
const CVG = 'vnas-CVG_APP';
const HOUR = 3600000;
const START = Math.floor(Date.now() / 1000) * 1000 + 72 * HOUR;
const hour = (n: number) => new Date(START + n * HOUR);

let db: Database;
let bookings: ReturnType<typeof stubBookingsClient>;

async function addEvent(id: string, from: number, to: number) {
	await db.insert(eventsTable).values({
		id,
		name: `Event ${id}`,
		type: 'home',
		rosterType: 'open',
		description: 'A made-up event.',
		startTime: hour(from),
		endTime: hour(to),
		isPublished: true,
		isRosterPublished: true
	});
	for (const position of [IND, CVG]) {
		await db.insert(eventPositionsTable).values({ eventId: id, position });
	}
}

beforeEach(async () => {
	db = await testDb();
	bookings = stubBookingsClient();
	const people = [
		['jane', 'T-RC', []],
		['alex', 'T-RC', []],
		['mentor', 'T-RC', ['MTR']],
		['student', 'A-GC', []],
		['trainee', 'A-GC', []]
	] as const;
	for (const [i, [name, certification, roles]] of people.entries()) {
		await seedMember(db, {
			cid: `100000${i + 1}`,
			firstName: name,
			lastName: 'Sample',
			certification,
			roles: [...roles],
			user: { id: name, email: `${name}@private.example.test` }
		});
	}
	await addEvent('a', 0, 24);
});

const CIDS: Record<string, string> = { jane: '1000001', alex: '1000002', mentor: '1000003' };

/** A request by `by`; everyone here is an event manager unless `roles` says otherwise. */
const request = (fields: Record<string, string> | [string, string][], by = 'mentor', event = 'a') =>
	({
		params: { id: event },
		url: new URL(`https://site.example.test/events/${event}/positions`),
		depends: () => {},
		locals: {
			db,
			bookings,
			roles: [Role.CAN_MANAGE_EVENTS],
			user: { id: by, cid: CIDS[by], membership: 'controller' },
			session: { userId: by },
			positions: async () => [cmsPosition('IND_APP'), cmsPosition('CVG_APP')]
		},
		request: new Request('https://site.example.test', {
			method: 'POST',
			body: new URLSearchParams(fields)
		})
	}) as never;

type Wanted = { id?: string; start: Date; end: Date };
const span = (from: number, to: number, id?: string): Wanted => ({
	id,
	start: hour(from),
	end: hour(to)
});
const split = (shifts: Wanted[], positions = [IND], event = 'a') =>
	actions.saveShifts(
		request(
			[
				...positions.map((p): [string, string] => ['positions', p]),
				['shifts', JSON.stringify(shifts)]
			],
			'mentor',
			event
		)
	);
const slots = (position = IND, event = 'a') =>
	db.query.eventPositionsTable.findMany({
		where: (t, { and }) => and(eq(t.eventId, event), eq(t.position, position)),
		orderBy: (t) => [asc(t.shiftStart)]
	});
const signUp = (shiftId: string | null, position = IND, by = 'jane') =>
	eventActions.signUpForPosition(request({ position, shiftId: shiftId ?? '' }, by));
const refusal = (status: number, error: RegExp) => ({
	status,
	data: { error: expect.stringMatching(error) }
});
const FOUR = [span(0, 4), span(4, 8), span(8, 12)];

describe('splitting positions into shifts', () => {
	it('gives each its own slot, on every position chosen, and only those', async () => {
		expect(await split(FOUR)).toEqual({ success: true });

		const shifts = await slots();
		expect(shifts.map(({ shiftStart, shiftEnd }) => [shiftStart, shiftEnd])).toEqual(
			FOUR.map(({ start, end }) => [start, end])
		);
		expect(new Set(shifts.map(({ shiftId }) => shiftId)).size).toBe(3);
		expect((await slots(CVG)).map(({ shiftId }) => shiftId)).toEqual([null]);

		await split([span(0, 6)], [IND, CVG]);
		expect(await slots()).toHaveLength(1);
		expect(await slots(CVG)).toMatchObject([{ shiftStart: hour(0), shiftEnd: hour(6) }]);
	});

	it('goes back to one slot for the whole event with none', async () => {
		await split(FOUR);
		await split([]);

		expect(await slots()).toMatchObject([{ shiftId: null, shiftStart: null, userId: null }]);
	});

	it('refuses to drop anyone, and changes nothing', async () => {
		await signUp(null);
		expect(await split(FOUR)).toMatchObject(refusal(409, /jane Sample is on .*whole event/));
		expect(await slots()).toMatchObject([{ shiftId: null, userId: 'jane' }]);

		await eventActions.unassignFromPosition(request({ position: IND }, 'jane'));
		await split(FOUR);
		await signUp((await slots())[1].shiftId);
		expect(await split([span(0, 4)])).toMatchObject(refusal(409, /jane Sample is on/));
		expect(await slots()).toHaveLength(3);
	});

	it.each([
		['overlapping shifts', JSON.stringify([span(0, 4), span(3, 8)]), /overlaps/],
		['shifts outside the event', JSON.stringify([span(22, 26)]), /outside the event/],
		['a shift with no end', JSON.stringify([{ start: hour(0) }]), /start and an end/],
		['something else', 'nonsense', /start and an end/]
	])('refuses %s', async (_, shifts, error) => {
		const result = await actions.saveShifts(request({ positions: IND, shifts }));
		expect(result).toMatchObject(refusal(400, error));
		expect(await slots()).toHaveLength(1);
	});

	it('moves the booking of a held shift with its times, and leaves the others', async () => {
		await split(FOUR);
		const [first, second] = await slots();
		await signUp(first.shiftId);
		await signUp(second.shiftId, IND, 'alex');

		await split([span(1, 4, first.shiftId!), span(4, 8, second.shiftId!)]);

		expect(bookings.updateBooking).toHaveBeenCalledOnce();
		expect(bookings.updateBooking).toHaveBeenCalledWith({
			externalId: await eventBookingId('a', IND, CIDS.jane, first.shiftId),
			start: hour(1),
			end: hour(4)
		});
	});

	it("refuses times that put a shift's controller in two places at once", async () => {
		await split([span(0, 4)]);
		await split([span(4, 8)], [CVG]);
		const [ind] = await slots();
		await signUp(ind.shiftId);
		await signUp((await slots(CVG))[0].shiftId, CVG);

		expect(await split([span(0, 5, ind.shiftId!)])).toMatchObject(refusal(409, /same time/));
		expect(await slots()).toMatchObject([{ shiftEnd: hour(4) }]);
	});
});

describe('signing up for shifts', () => {
	it('takes several, on any position, but never two at once', async () => {
		await split(FOUR, [IND, CVG]);
		const [first, second] = await slots();
		const cvg = await slots(CVG);

		expect(await signUp(first.shiftId)).toEqual({ success: true });
		expect(await signUp(cvg[0].shiftId, CVG)).toMatchObject(refusal(409, /at that time/));
		expect(await signUp(cvg[1].shiftId, CVG)).toEqual({ success: true });
		expect(await signUp(second.shiftId)).toMatchObject(refusal(409, /at that time/));

		expect(bookings.createBooking).toHaveBeenCalledTimes(2);
		expect(bookings.createBooking).toHaveBeenLastCalledWith({
			externalId: await eventBookingId('a', CVG, CIDS.jane, cvg[1].shiftId),
			cid: 1000001,
			callsign: 'CVG_APP',
			type: 'event',
			start: hour(4),
			end: hour(8)
		});
	});

	it('counts a position held all event as being at the same time as every shift', async () => {
		await split(FOUR);
		await signUp(null, CVG);

		expect(await signUp((await slots())[2].shiftId)).toMatchObject(refusal(409, /at that time/));
	});

	it('needs a shift that is there', async () => {
		await split(FOUR);
		expect(await signUp(null)).toMatchObject(refusal(409, /isn't open/));
		expect(await signUp('gone')).toMatchObject(refusal(409, /isn't open/));
	});

	it('gives up one shift and keeps the others', async () => {
		await split(FOUR);
		const [first, second] = await slots();
		await signUp(first.shiftId);
		await signUp(second.shiftId);

		await eventActions.unassignFromPosition(
			request({ position: IND, shiftId: first.shiftId! }, 'jane')
		);

		expect((await slots()).map(({ userId }) => userId)).toEqual([null, 'jane', null]);
		expect(bookings.cancelBooking).toHaveBeenCalledOnce();
		expect(bookings.cancelBooking).toHaveBeenCalledWith({
			externalId: await eventBookingId('a', IND, CIDS.jane, first.shiftId)
		});
	});
});

describe('managing shifts', () => {
	const assign = (
		shiftId: string | null,
		userId: string,
		monitorUserId = '',
		event = 'a',
		p = IND
	) =>
		actions.updateAssignment(
			request({ positionId: p, shiftId: shiftId ?? '', userId, monitorUserId }, 'mentor', event)
		);

	it('assigns one shift, and logs which', async () => {
		await split(FOUR);
		await assign((await slots())[1].shiftId, 'alex');

		expect((await slots()).map(({ userId }) => userId)).toEqual([null, 'alex', null]);
		const page = (await callLoad(load, request({}))) as { positionLog: object[] };
		expect(page.positionLog).toMatchObject([
			{ userId: 'alex', shiftStart: hour(4), shiftEnd: hour(8) }
		]);
	});

	it('lets a monitor take a student each shift, but one at a time', async () => {
		await split(FOUR, [IND, CVG]);
		const ind = await slots();
		const cvg = await slots(CVG);
		await assign(ind[0].shiftId, 'student', 'mentor');

		expect(await assign(cvg[0].shiftId, 'trainee', 'mentor', 'a', CVG)).toMatchObject(
			refusal(409, /already has a student/)
		);
		expect(await assign(ind[1].shiftId, 'trainee', 'mentor')).toEqual({ success: true });

		// Another event at the same time as only the first shift
		await addEvent('b', -2, 2);
		await addEvent('c', 9, 11);
		expect(await assign(null, 'trainee', 'mentor', 'b')).toMatchObject({ status: 409 });
		expect(await assign(null, 'trainee', 'mentor', 'c')).toEqual({ success: true });
	});

	it("refuses times that give a shift's monitor a second student", async () => {
		await split([span(0, 4)]);
		const [shift] = await slots();
		await assign(shift.shiftId, 'student', 'mentor');
		await addEvent('b', 6, 8);
		await assign(null, 'trainee', 'mentor', 'b');

		expect(await split([span(0, 7, shift.shiftId!)])).toMatchObject(
			refusal(409, /another student at "Event b"/)
		);
		expect(await split([span(0, 6, shift.shiftId!)])).toEqual({ success: true });
	});

	it('removes one shift, or the position with all of them', async () => {
		await split(FOUR);
		const [first, second] = await slots();
		await signUp(first.shiftId);
		await signUp(second.shiftId, IND, 'alex');

		await actions.removePosition(request({ position: IND, shiftId: first.shiftId! }));
		expect(await slots()).toHaveLength(2);
		expect(bookings.cancelBooking).toHaveBeenCalledTimes(1);

		await actions.removePosition(request({ position: IND }));
		expect(await slots()).toHaveLength(0);
		expect(bookings.cancelBooking).toHaveBeenCalledTimes(2);
		expect(await slots(CVG)).toHaveLength(1);
	});
});

describe('shift bookings', () => {
	it('are put right by a resync, each at its own hours', async () => {
		await split(FOUR);
		const [first, second] = await slots();
		await signUp(first.shiftId);
		await signUp(second.shiftId);
		const event = (await db.query.eventsTable.findFirst())!;
		const client = stubBookingsClient({
			listed: [
				{
					id: 1,
					externalId: await eventBookingId('a', IND, CIDS.jane, first.shiftId),
					callsign: 'IND_APP',
					cid: 1000001,
					type: 'event',
					start: formatBookingTime(hour(0)),
					end: formatBookingTime(hour(4))
				}
			]
		});

		expect(await resyncEvent(client, db, event)).toMatchObject({ booked: 1, unchanged: 1 });
		expect(client.createBooking).toHaveBeenCalledWith(
			expect.objectContaining({ start: hour(4), end: hour(8) })
		);
	});

	it('keep a problem for each shift', async () => {
		await split(FOUR);
		const [first, second] = await slots();
		bookings.createBooking.mockRejectedValueOnce(new Error('no'));
		await signUp(first.shiftId);
		await signUp(second.shiftId);

		expect(await readBookingProblems(db, 'a')).toMatchObject([
			{ shiftId: first.shiftId, shiftStart: hour(0), shiftEnd: hour(4) }
		]);
	});
});

describe("changing the event's hours", () => {
	const move = async (from: number, to: number) => {
		try {
			return await editActions.default(
				request({
					name: 'Event a',
					type: 'home',
					rosterType: 'open',
					description: 'A made-up event.',
					bannerUrl: '',
					startTime: hour(from).toISOString(),
					endTime: hour(to).toISOString()
				})
			);
		} catch (thrown) {
			return thrown;
		}
	};

	it('moves shifts and their bookings with an event moved whole', async () => {
		await split(FOUR);
		await signUp((await slots())[1].shiftId);

		expect(await move(2, 26)).toMatchObject({ status: 302 });
		expect((await slots()).map(({ shiftStart }) => shiftStart)).toEqual([
			hour(2),
			hour(6),
			hour(10)
		]);
		expect(bookings.updateBooking).toHaveBeenCalledOnce();
		expect(bookings.updateBooking).toHaveBeenCalledWith(
			expect.objectContaining({ start: hour(6), end: hour(10) })
		);
	});

	it('moves back-to-back bookings without one landing on the next', async () => {
		await split(FOUR);
		for (const { shiftId } of await slots()) await signUp(shiftId);
		const starts = () =>
			(bookings.updateBooking.mock.calls as unknown as [{ start: Date }][]).map(([b]) => b.start);

		await move(2, 26);
		expect(starts()).toEqual([hour(10), hour(6), hour(2)]);

		bookings.updateBooking.mockClear();
		await move(1, 25);
		expect(starts()).toEqual([hour(1), hour(5), hour(9)]);
	});

	it('leaves shifts be when the event gets longer, and refuses to cut one off', async () => {
		await split(FOUR);
		await signUp((await slots())[2].shiftId);

		expect(await move(0, 30)).toMatchObject({ status: 302 });
		expect(bookings.updateBooking).not.toHaveBeenCalled();

		expect(await move(0, 10)).toMatchObject({
			status: 400,
			data: { form: { errors: { endTime: [expect.stringContaining('outside these hours')] } } }
		});
		expect(await slots()).toHaveLength(3);
	});
});
