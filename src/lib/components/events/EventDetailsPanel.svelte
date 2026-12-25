<script lang="ts">
	import { format } from 'date-fns';
	import { utc } from '@date-fns/utc';
	import IconGlobe from '~icons/mdi/earth';
	import IconClock from '~icons/mdi/clock';
	import IconInformation from '~icons/mdi/information';
	import Panel from '$lib/components/Panel.svelte';
	import type { Event } from '$lib/db/schema/events';
	import RosterTypeBadge from './RosterTypeBadge.svelte';
	import EventTypeBadge from './EventTypeBadge.svelte';
	import { supportsRosters } from '$lib/config/events';

	let { event }: { event: Event } = $props();
</script>

<!-- One end of the event: its date and time in UTC, then in the reader's zone -->
{#snippet moment(label: string, time: Date)}
	<div class="flex gap-4">
		<dt class="w-12 flex-shrink-0 text-sm font-medium text-slate-400">{label}</dt>
		<dd class="space-y-2">
			<div class="flex items-center gap-3 text-sm">
				<IconGlobe class="h-4 w-4 flex-shrink-0 text-sky-400" />
				<span class="w-24 font-medium text-sky-300">{format(utc(time), 'MMM d, yyyy')}</span>
				<span class="text-white tabular-nums">{format(utc(time), 'HH:mm')}</span>
				<span class="text-xs font-medium text-sky-400/70 uppercase">UTC</span>
			</div>
			<div class="flex items-center gap-3 text-sm">
				<IconClock class="h-4 w-4 flex-shrink-0 text-gray-400" />
				<span class="w-24 font-medium text-gray-300">{format(time, 'MMM d, yyyy')}</span>
				<span class="text-white tabular-nums">{format(time, 'HH:mm')}</span>
				<span class="text-xs font-medium text-gray-400/70 uppercase">{format(time, 'zzz')}</span>
			</div>
		</dd>
	</div>
{/snippet}

<Panel title="Event Information" icon={IconInformation} mode="dark">
	<div class="p-6">
		<div class="space-y-4">
			<!-- Badges -->
			<div class="flex items-center gap-2">
				<EventTypeBadge eventType={event.type} />
				{#if supportsRosters(event.type)}
					<RosterTypeBadge rosterType={event.rosterType} />
				{/if}
			</div>

			<!-- Event Times -->
			{#if event.startTime && event.endTime}
				<dl class="space-y-4">
					{@render moment('Starts', event.startTime)}
					{@render moment('Ends', event.endTime)}
				</dl>
			{/if}
		</div>
	</div>
</Panel>
