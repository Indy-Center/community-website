<script lang="ts">
	import { Icon } from '@indy-center/centerline-svelte';
	import { mdiChevronLeft, mdiChevronRight, mdiRadar } from '@mdi/js';
	import { eventDay, shiftNames, spanKey, zuluHours, type ShiftTimes } from '$lib/utils/shifts';

	// Moves between an event's shifts. Centerline's Pagination in looks and behaviour, but its buttons
	// can only be numbers, and a shift is known by its times.
	type Props = {
		event: { startTime: Date };
		/** The event's shifts, in order. */
		shifts: ShiftTimes[];
		/** How many of each shift's positions someone holds, in the same order. */
		filled: { held: number; total: number }[];
		/** The shift shown, as its place in `shifts`. */
		current: number;
		onchange: (index: number) => void;
	};
	let { event, shifts, filled, current, onchange }: Props = $props();

	// Days are the event's own, in Zulu. Only the shown shift's day lists its times, since the same
	// times come round again on each.
	const dayOf = (shift: ShiftTimes) => eventDay(event, shift.start);
	const days = $derived([...new Set(shifts.map(dayOf))]);
	const day = $derived(dayOf(shifts[current]));
	const names = $derived(shiftNames(shifts));

	const control =
		'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
	const look = (isCurrent: boolean) =>
		isCurrent
			? 'bg-primary font-semibold text-primary-foreground'
			: 'text-foreground-soft hover:bg-muted hover:text-foreground';
</script>

{#snippet step(name: string, to: number, icon: string)}
	<button
		type="button"
		aria-label={name}
		disabled={to < 0 || to >= shifts.length}
		onclick={() => onchange(to)}
		class="{control} text-foreground-soft enabled:hover:bg-muted enabled:hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
	>
		<Icon path={icon} size={20} />
	</button>
{/snippet}

<nav aria-label="Shifts" class="space-y-2">
	{#if days.length > 1}
		<div class="flex flex-wrap justify-center gap-1">
			{#each days as each (each)}
				<button
					type="button"
					aria-current={each === day ? 'true' : undefined}
					onclick={() => onchange(shifts.findIndex((shift) => dayOf(shift) === each))}
					class="{control} w-16 {look(each === day)}"
				>
					Day {each}
				</button>
			{/each}
		</div>
	{/if}
	<div class="flex items-center justify-between gap-1">
		{@render step('Previous shift', current - 1, mdiChevronLeft)}
		<!-- Set widths, so the bold of the shown shift, a little wider, moves nothing -->
		<div class="flex flex-1 flex-wrap justify-center gap-1">
			{#each shifts as shift, i (spanKey(shift))}
				{#if dayOf(shift) === day}
					<button
						type="button"
						aria-label="{zuluHours(shift)}, {filled[i].held} of {filled[i].total} filled"
						aria-current={i === current ? 'true' : undefined}
						onclick={() => onchange(i)}
						class="{control} flex-col py-1.5 {names[i].length > 5 ? 'w-28' : 'w-15'} {look(
							i === current
						)}"
					>
						{names[i]}
						<span class="inline-flex items-center gap-1 text-xs font-normal"
							><Icon path={mdiRadar} />{filled[i].held}/{filled[i].total}</span
						>
					</button>
				{/if}
			{/each}
		</div>
		{@render step('Next shift', current + 1, mdiChevronRight)}
	</div>
</nav>
