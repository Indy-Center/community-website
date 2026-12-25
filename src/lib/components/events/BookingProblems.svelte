<script lang="ts">
	import { enhance } from '$app/forms';
	import { Alert, Button, CopyButton } from '@indy-center/centerline-svelte';
	import { BOOKING_ERROR_LABELS, BookingErrorKind } from '$lib/bookingErrors';
	import { shiftLabel, shiftOf } from '$lib/utils/shifts';
	import type { EventBookingProblem } from '$lib/db/schema/events';

	type Props = {
		problems: Pick<
			EventBookingProblem,
			| 'id'
			| 'positionId'
			| 'callsign'
			| 'cid'
			| 'shiftId'
			| 'shiftStart'
			| 'shiftEnd'
			| 'action'
			| 'kind'
			| 'message'
			| 'createdAt'
		>[];
		/** The event, to say which of its days a shift is on. */
		event: { startTime: Date };
		/** The form action that dismisses them, e.g. `/events/<id>?/dismissBookingProblems`. */
		dismissAction: string;
		/** The form action that resyncs the event's bookings, when the booking system is set up. */
		resyncAction?: string;
	};

	let { problems, event, dismissAction, resyncAction }: Props = $props();

	const FAILED = { book: 'NOT booked', cancel: 'NOT cancelled', move: 'NOT moved' } as const;

	const label = (problem: Props['problems'][number]) =>
		BOOKING_ERROR_LABELS[problem.kind] ?? BOOKING_ERROR_LABELS[BookingErrorKind.UNKNOWN];

	const nameOf = (problem: Props['problems'][number]) => {
		const shift = shiftOf(problem);
		return `${problem.callsign ?? problem.positionId}${shift ? ` ${shiftLabel(event, shift)}` : ''}`;
	};

	const line = (problem: Props['problems'][number]) =>
		`${nameOf(problem)} for CID ${problem.cid} ${FAILED[problem.action]}: ${label(problem)}: ${problem.message}`;

	// What to paste to the tech team: every error, with when it happened
	const report = $derived(
		problems.map((problem) => `${problem.createdAt.toISOString()} ${line(problem)}`).join('\n')
	);

	let resyncing = $state(false);
</script>

{#if problems.length > 0}
	<Alert level="danger" title="Booking failed for some positions">
		<p>
			The roster is saved, but the booking system didn't take these changes, so these controllers'
			bookings are wrong. The tech team has been alerted in Discord. Once the cause is fixed, resync
			the bookings.
		</p>
		<ul class="my-2 list-disc pl-5">
			{#each problems as problem (problem.id)}
				<li>{line(problem)}</li>
			{/each}
		</ul>
		<div class="flex flex-wrap gap-2">
			{#if resyncAction}
				<form
					method="POST"
					action={resyncAction}
					use:enhance={() => {
						resyncing = true;
						return async ({ update }) => {
							await update();
							resyncing = false;
						};
					}}
				>
					<Button type="submit" size="sm" disabled={resyncing}>
						{resyncing ? 'Resyncing…' : 'Resync bookings'}
					</Button>
				</form>
			{/if}
			<CopyButton text={report} label="errors" />
			<form method="POST" action={dismissAction} use:enhance>
				<Button type="submit" variant="secondary" size="sm">Dismiss</Button>
			</form>
		</div>
	</Alert>
{/if}
