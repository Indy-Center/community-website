import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { eventsTable } from '$lib/db/schema/events';
import { stubBookingsClient } from '$lib/testing/bookings';
import { testDb } from '$lib/testing/db';
import type { AtcBooking } from '$lib/types/bookings';
import { Role } from '$lib/utils/permissions';
import {
	actions as editActions,
	load as editLoad
} from '../../routes/events/[id]/edit/+page.server';
import { actions as newActions, load as newLoad } from '../../routes/events/new/+page.server';
import { readAirportBookings, readAirportEvents } from './airportReads';

vi.mock('$lib/server/vatsim/vatsimDataClient', () => ({
	fetchEvents: async () => [
		{
			id: 7,
			name: 'Imported',
			description: 'A made-up event.',
			banner: '',
			airports: [{ icao: 'KIND' }, { icao: 'CYYZ' }],
			start_time: '2027-01-10T20:00:00Z',
			end_time: '2027-01-10T23:00:00Z'
		}
	]
}));

const NOW = new Date('2027-01-10T12:00:00Z');
const at = (hours: number) => new Date(NOW.getTime() + hours * 3600000);

const event = (
	id: string,
	airports: string[],
	from: number,
	to: number,
	isPublished = true,
	bannerUrl: string | null = null
) => ({
	id,
	name: `Event ${id}`,
	type: 'home',
	bannerUrl,
	description: 'A made-up event.',
	airports,
	startTime: at(from),
	endTime: at(to),
	isPublished
});

const booking = (
	callsign: string,
	start: string,
	end: string,
	type: AtcBooking['type'] = 'booking'
): AtcBooking => ({
	id: 1,
	externalId: null,
	callsign,
	cid: 1000001,
	type,
	start,
	end
});

describe('readAirportEvents', () => {
	it('gives the published events there that haven’t ended, soonest first', async () => {
		const db = await testDb();
		await db
			.insert(eventsTable)
			.values([
				event('later', ['CVG', 'IND'], 48, 50, true, 'https://img.example.test/later.png'),
				event('on-now', ['IND'], -1, 1, true, ''),
				event('ended', ['IND'], -5, 0),
				event('draft', ['IND'], 5, 6, false),
				event('elsewhere', ['CVG'], 5, 6),
				event('no-airport', [], 5, 6)
			]);

		expect(await readAirportEvents(db, 'IND', NOW)).toEqual([
			{ id: 'on-now', name: 'Event on-now', bannerUrl: null, start: at(-1), end: at(1) },
			{
				id: 'later',
				name: 'Event later',
				bannerUrl: 'https://img.example.test/later.png',
				start: at(48),
				end: at(50)
			}
		]);
		expect(await readAirportEvents(db, 'kind', NOW)).toHaveLength(2);
		expect(await readAirportEvents(db, 'SDF', NOW)).toEqual([]);
	});
});

describe('readAirportBookings', () => {
	it('gives the airport’s own positions, soonest first, without who booked', async () => {
		const client = stubBookingsClient({
			listed: [
				booking('IND_F_APP', '2027-01-11 00:00:00', '2027-01-11 02:00:00', 'event'),
				booking('IND_TWR', '2027-01-10 11:00:00', '2027-01-10 13:00:00'),
				booking('IND_GND', '2027-01-10 10:00:00', '2027-01-10 12:00:00'),
				booking('IND_17_CTR', '2027-01-10 20:00:00', '2027-01-10 22:00:00'),
				booking('CVG_TWR', '2027-01-10 20:00:00', '2027-01-10 22:00:00')
			]
		});

		expect(await readAirportBookings(client, 'KIND', NOW)).toEqual([
			{ callsign: 'IND_TWR', type: 'booking', start: at(-1), end: at(1) },
			{ callsign: 'IND_F_APP', type: 'event', start: at(12), end: at(14) }
		]);
		expect(await readAirportBookings(client, 'SDF', NOW)).toEqual([]);
	});

	it('gives null, not an empty list, when bookings can’t be read', async () => {
		const client = stubBookingsClient();
		client.listOrgBookings.mockRejectedValue(new Error('down'));

		expect(await readAirportBookings(client, 'IND', NOW)).toBeNull();
		expect(await readAirportBookings(undefined, 'IND', NOW)).toBeNull();
	});
});

describe('an event’s airports on its form', () => {
	const request = (db: unknown, airports: string, query = '') =>
		({
			params: { id: 'a' },
			url: new URL(`https://site.example.test/events/new${query}`),
			locals: {
				db,
				roles: [Role.CAN_MANAGE_EVENTS],
				user: { id: 'manager' },
				positions: async () => []
			},
			request: new Request('https://site.example.test', {
				method: 'POST',
				body: new URLSearchParams({
					name: 'Saved',
					type: 'home',
					rosterType: 'none',
					description: 'A made-up event.',
					airports,
					startTime: at(1).toISOString(),
					endTime: at(3).toISOString()
				})
			})
		}) as never;

	it('are saved as FAA identifiers, once each, and come back to the form', async () => {
		const db = await testDb();
		await db.insert(eventsTable).values(event('a', [], 1, 3));

		await expect(editActions.default(request(db, 'kind, cvg  IND'))).rejects.toMatchObject({
			status: 302
		});
		const saved = await db.query.eventsTable.findFirst({ where: eq(eventsTable.id, 'a') });
		expect(saved?.airports).toEqual(['IND', 'CVG']);
		expect(await editLoad(request(db, ''))).toMatchObject({
			form: { data: { airports: 'IND, CVG' } }
		});

		await expect(newActions.default(request(db, 'SDF'))).rejects.toMatchObject({ status: 302 });
		expect((await db.query.eventsTable.findMany()).map(({ airports }) => airports)).toContainEqual([
			'SDF'
		]);
	});

	it('are refused when they aren’t codes', async () => {
		const db = await testDb();
		await db.insert(eventsTable).values(event('a', ['IND'], 1, 3));

		expect(await editActions.default(request(db, 'Indianapolis'))).toMatchObject({
			status: 400,
			data: { form: { errors: { airports: [expect.stringMatching(/airport codes/)] } } }
		});
	});

	it('are filled in from a VATSIM import', async () => {
		expect(await newLoad(request(null, '', '?importId=7'))).toMatchObject({
			form: { data: { airports: 'IND, CYYZ' } }
		});
	});
});
