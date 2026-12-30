import { z } from 'zod';
import { isAirportCode, parseAirports } from '$lib/utils/airports';

export const eventPositionSchema = z.object({
	eventId: z.string().min(1),
	facility: z.string().min(1),
	position: z.string().min(1),
	requiredEndorsements: z.array(z.string()).min(0).optional(),
	requiredCertifications: z.array(z.string()).min(0).optional(),
	opensAt: z.date(),
	closesAt: z.date()
});

export const eventSchema = z.object({
	name: z.string().min(1, { message: 'Event name is required' }),
	description: z.string().min(1, { message: 'Event description is required' }),
	bannerUrl: z.url({ message: 'Event banner URL is invalid' }).optional().nullable(),
	// As typed; the actions save it through parseAirports
	airports: z
		.string()
		.refine((text) => parseAirports(text).every(isAirportCode), {
			message: 'Enter airport codes separated by commas, such as IND, CVG'
		})
		.default(''),
	type: z.enum(['support', 'staffing', 'home', 'community', 'group_flight', 'other']),
	rosterType: z.enum(['none', 'open', 'assigned']),
	// Links controllers to /bookings from an event with no roster; ignored on any other
	bookingLink: z.boolean().default(false),
	// These are UTC ISO strings from our DateTimeInput component
	// No transformation needed - they're already in proper UTC format
	startTime: z
		.string()
		.min(1, { message: 'Event start time is required' })
		.transform((str) => new Date(str)),
	endTime: z
		.string()
		.min(1, { message: 'Event end time is required' })
		.transform((str) => new Date(str))
});

export type EventSchema = typeof eventSchema;
