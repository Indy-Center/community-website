import { BOOKING_ERROR_LABELS, type BookingErrorKind } from '$lib/bookingErrors';
import type { Event, EventBookingProblem } from '$lib/db/schema/events';
import { LarryChannel, type LarryMessage } from '$lib/server/larry';
import { shiftLabel, type ShiftTimes } from '$lib/utils/shifts';

/** One position the booking system didn't take, as the sync collected it. */
export type FailedBooking = {
	positionId: string;
	callsign: string | null;
	cid: string;
	/** The shift it was for, when the position is split into shifts. */
	shift?: ShiftTimes | null;
	action: EventBookingProblem['action'];
	kind: BookingErrorKind;
	message: string;
};

// What the controller is left with when each action fails
const OUTCOME = {
	book: 'NOT booked',
	cancel: 'NOT cancelled (still on the calendar)',
	move: 'NOT moved to the new hours'
} as const;

// Discord's limits: 25 fields an embed, 1024 characters a field value
const MAX_FIELDS = 20;
const clip = (text: string, max = 1024) =>
	text.length > max ? `${text.slice(0, max - 1)}…` : text;

const unix = (date: Date) => Math.floor(date.getTime() / 1000);

/**
 * The tech team's alert that event bookings failed: one message for everything one roster change
 * (or resync) couldn't do, saying plainly which controllers aren't booked and why, with a link to
 * the event's positions page, where a manager can resync once the cause is fixed.
 */
export function bookingFailedAlert(
	event: Pick<Event, 'id' | 'name' | 'startTime' | 'endTime'>,
	failures: FailedBooking[],
	names: Record<string, string>,
	positionsUrl: string
): LarryMessage {
	const shown = failures.slice(0, MAX_FIELDS);
	const more = failures.length - shown.length;
	const nameOf = ({ callsign, positionId, shift }: FailedBooking) =>
		[callsign ?? positionId, shift && shiftLabel(event, shift)].filter(Boolean).join(' · ');
	const title =
		failures.length === 1
			? `❌ Event booking failed: ${nameOf(shown[0])}`
			: `❌ ${failures.length} event bookings failed`;

	return {
		channel: LarryChannel.BOOKINGS_ALERTS,
		embeds: [
			{
				title,
				description: clip(
					[
						`**${event.name}** · <t:${unix(event.startTime)}:f> – <t:${unix(event.endTime)}:t>`,
						"The roster on the site is saved, but the booking system didn't take these changes. Fix the cause, then press **Resync bookings** on the event's positions page.",
						more > 0 ? `…and ${more} more, listed on the event page.` : ''
					]
						.filter(Boolean)
						.join('\n\n'),
					4096
				),
				color: 0xed4245,
				fields: shown.map((failure) => ({
					name: clip(`${nameOf(failure)} · ${OUTCOME[failure.action]}`, 256),
					value: clip(
						[
							`**Controller:** ${names[failure.cid] ? `${names[failure.cid]} (${failure.cid})` : failure.cid}`,
							`**Error:** ${BOOKING_ERROR_LABELS[failure.kind]}`,
							`**Reason:** ${failure.message}`
						].join('\n')
					),
					inline: false
				})),
				footer: { text: `Event ID: ${event.id}` },
				timestamp: new Date().toISOString()
			}
		],
		buttons: [{ label: 'Open event positions', url: positionsUrl }],
		allowedMentions: { parse: [] }
	};
}
