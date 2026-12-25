<script lang="ts">
	import { Alert, EmptyState, Position, Time } from '@indy-center/centerline-svelte';
	import Badge from '$lib/components/Badge.svelte';
	import Panel from '$lib/components/Panel.svelte';
	import type { BookingType } from '$lib/types/bookings';
	import { parseBookingTime } from '$lib/utils/bookings';
	import IconCalendarClock from '~icons/mdi/calendar-clock';

	type Props = {
		/** What's booked during the event; null when the booking system couldn't be read. */
		bookings:
			| {
					id: number;
					callsign: string;
					type: BookingType;
					start: string;
					end: string;
					/** Who booked it, for signed-in members only; the name is null off the roster. */
					controller?: { cid: number; name: string | null };
			  }[]
			| null;
		/** Whether the event runs past a day, so a time alone wouldn't say which day. */
		showDates: boolean;
	};

	let { bookings, showDates }: Props = $props();

	const typeColors = {
		booking: 'sky',
		event: 'purple',
		exam: 'orange',
		training: 'green'
	} as const;
</script>

<Panel title="Booked Positions" icon={IconCalendarClock}>
	{#if !bookings}
		<div class="p-6">
			<Alert level="caution" title="Bookings can't be shown right now">
				The site couldn't reach the booking system, so positions may already be booked.
			</Alert>
		</div>
	{:else if bookings.length === 0}
		<div class="p-6">
			<EmptyState size="inline">No positions are booked during this event yet.</EmptyState>
		</div>
	{:else}
		<ul class="divide-y divide-slate-700/60">
			{#each bookings as booking (booking.id)}
				<li class="flex items-center justify-between gap-4 px-6 py-3 text-sm">
					<div class="flex min-w-0 items-center gap-3">
						<Position class="min-w-0" callsign={booking.callsign} />
						{#if booking.type !== 'booking'}
							<Badge label={booking.type} color={typeColors[booking.type]} size="sm" />
						{/if}
					</div>
					<div class="shrink-0 text-right">
						{#if booking.controller?.name}
							<a
								href="/profile/{booking.controller.cid}"
								class="block font-medium text-white hover:text-sky-300"
							>
								{booking.controller.name}
							</a>
						{:else if booking.controller}
							<span class="block font-medium text-white">{booking.controller.cid}</span>
						{/if}
						<Time
							class="text-slate-300"
							value={parseBookingTime(booking.start)}
							end={parseBookingTime(booking.end)}
							zone="zulu"
							show={showDates ? 'datetime' : 'time'}
						/>
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</Panel>
