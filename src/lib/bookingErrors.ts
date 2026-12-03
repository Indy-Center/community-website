/**
 * What went wrong when the site tried to book, cancel or move a booking. The first group matches the
 * booking system's documented errors (its API's "HTTP Status Codes" and "Common Errors"); the rest
 * are failures on our side of the call. Stored with each event booking problem and shown in the
 * bookings-alerts message, so the tech team can tell a refusal from an outage at a glance.
 */
export enum BookingErrorKind {
	/** 422: the booking system rejected a field, e.g. a callsign without a valid suffix. */
	VALIDATION = 'validation',
	/** 400: another booking already holds this callsign at these times. */
	OVERLAP = 'overlap',
	/** 400: the booking belongs to another organization. */
	WRONG_ORGANIZATION = 'wrong_organization',
	/** 400: any other refusal. */
	BAD_REQUEST = 'bad_request',
	/** 401 or 403: our API key is missing, wrong or not allowed. */
	UNAUTHORIZED = 'unauthorized',
	/** 404: the booking (or what it points at) doesn't exist. */
	NOT_FOUND = 'not_found',
	/** 429: the booking system's rate limit. */
	RATE_LIMITED = 'rate_limited',
	/** 500 or above: the booking system failed. */
	SERVER_ERROR = 'server_error',
	/** The booking system couldn't be reached, or took too long to answer. */
	UNREACHABLE = 'unreachable',
	/** The vNAS position data, which gives a position's callsign, couldn't be read. */
	POSITION_DATA = 'position_data',
	/** vNAS lists no callsign for the position, so there is nothing to book. */
	NO_CALLSIGN = 'no_callsign',
	/** Anything else. */
	UNKNOWN = 'unknown'
}

/** Each kind in a few words, for alerts and the event page. */
export const BOOKING_ERROR_LABELS: Record<BookingErrorKind, string> = {
	[BookingErrorKind.VALIDATION]: 'Validation error (422)',
	[BookingErrorKind.OVERLAP]: 'Overlaps another booking (400)',
	[BookingErrorKind.WRONG_ORGANIZATION]: 'Wrong organization (400)',
	[BookingErrorKind.BAD_REQUEST]: 'Bad request (400)',
	[BookingErrorKind.UNAUTHORIZED]: 'Unauthorized: check the API key (401)',
	[BookingErrorKind.NOT_FOUND]: 'Not found (404)',
	[BookingErrorKind.RATE_LIMITED]: 'Rate limited (429)',
	[BookingErrorKind.SERVER_ERROR]: 'Booking system error (5xx)',
	[BookingErrorKind.UNREACHABLE]: "Booking system didn't answer",
	[BookingErrorKind.POSITION_DATA]: 'vNAS position data unavailable',
	[BookingErrorKind.NO_CALLSIGN]: 'No callsign for this position in vNAS',
	[BookingErrorKind.UNKNOWN]: 'Unknown error'
};

/** The kind for a booking system answer, from its status and its message. */
export function bookingErrorKind(status: number, message = ''): BookingErrorKind {
	if (status === 422) return BookingErrorKind.VALIDATION;
	if (status === 401 || status === 403) return BookingErrorKind.UNAUTHORIZED;
	if (status === 404) return BookingErrorKind.NOT_FOUND;
	if (status === 408) return BookingErrorKind.UNREACHABLE;
	if (status === 429) return BookingErrorKind.RATE_LIMITED;
	if (status >= 500) return BookingErrorKind.SERVER_ERROR;
	if (status === 400) {
		if (/overlap/i.test(message)) return BookingErrorKind.OVERLAP;
		if (/own organi[sz]ation/i.test(message)) return BookingErrorKind.WRONG_ORGANIZATION;
		return BookingErrorKind.BAD_REQUEST;
	}
	return BookingErrorKind.UNKNOWN;
}

/** An error that knows its kind: thrown by the bookings client and the event booking sync. */
export class BookingError extends Error {
	constructor(
		readonly kind: BookingErrorKind,
		message: string,
		/** The booking system's HTTP status, when it answered. */
		readonly status?: number
	) {
		super(message);
		this.name = 'BookingError';
	}
}

/** The kind of anything thrown while booking. */
export const kindOf = (error: unknown): BookingErrorKind =>
	error instanceof BookingError ? error.kind : BookingErrorKind.UNKNOWN;
