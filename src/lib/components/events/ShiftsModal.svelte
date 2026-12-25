<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import {
		Alert,
		Button,
		Checkbox,
		DateTimeInput,
		Field,
		Fieldset,
		Input,
		Modal
	} from '@indy-center/centerline-svelte';
	import { eventDay, shiftOf, splitEvent, type Hours, type Slot } from '$lib/utils/shifts';

	type Props = {
		open: boolean;
		event: Hours;
		/** The position whose shifts these are, and its slots now. */
		position: { id: string; name: string };
		slots: Slot[];
		/** The event's other positions, which can be given the same shifts. */
		others: { id: string; name: string }[];
	};
	let { open = $bindable(), event, position, slots, others }: Props = $props();

	type Row = { key: number; id: string | null; start?: string; end?: string };
	let nextKey = 0;
	const row = (start?: Date, end?: Date, id: string | null = null): Row => ({
		key: nextKey++,
		id,
		start: start?.toISOString(),
		end: end?.toISOString()
	});

	// What the position has now, to edit. The page makes this component anew each time it opens.
	let rows = $state<Row[]>(
		slots.flatMap((slot) => {
			const shift = shiftOf(slot);
			return shift ? [row(shift.start, shift.end, shift.id)] : [];
		})
	);
	let every = $state('4');
	let error = $state<string>();
	let saving = $state(false);

	const fill = () => {
		rows = splitEvent(event, Number(every)).map(({ start, end }) => row(start, end));
	};
	// The next shift starts where the last one ends
	const add = () => {
		const last = rows.at(-1)?.end;
		rows = [...rows, row(last ? new Date(last) : event.startTime)];
	};

	const dayOf = ({ start }: Row) => (start ? `Day ${eventDay(event, new Date(start))}` : '');

	const save: SubmitFunction = ({ cancel }) => {
		error = undefined;
		if (rows.some(({ start, end }) => !start || !end)) {
			error = 'Give every shift a start and an end.';
			return cancel();
		}
		saving = true;
		return async ({ result, update }) => {
			if (result.type === 'success') {
				await update({ reset: false });
				open = false;
			} else if (result.type === 'failure' || result.type === 'error') {
				const message = result.type === 'failure' ? result.data?.error : undefined;
				error = message ?? "The shifts couldn't be saved. Please try again.";
			}
			saving = false;
		};
	};
</script>

<Modal bind:open title="Shifts for {position.name}" size="lg">
	<form id="shifts-form" method="POST" action="?/saveShifts" use:enhance={save} class="space-y-6">
		<input type="hidden" name="positions" value={position.id} />
		<input
			type="hidden"
			name="shifts"
			value={JSON.stringify(rows.map(({ id, start, end }) => ({ id, start, end })))}
		/>
		<p>
			Each shift gets its own controller and booking. With no shifts, one controller works the whole
			event.
		</p>

		<div class="flex flex-wrap items-end gap-3">
			<Field label="Hours per shift" class="w-36">
				{#snippet children(control)}
					<Input {...control} type="number" min="0.5" max="13" step="0.5" bind:value={every} />
				{/snippet}
			</Field>
			<Button variant="secondary" onclick={fill}>Split the event evenly</Button>
		</div>

		{#each rows as shift, i (shift.key)}
			<Fieldset legend={[`Shift ${i + 1}`, dayOf(shift)].filter(Boolean).join(' · ')}>
				<div class="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_1fr_auto]">
					<Field label="Start">
						{#snippet children(control)}
							<DateTimeInput {...control} bind:value={shift.start} />
						{/snippet}
					</Field>
					<Field label="End">
						{#snippet children(control)}
							<DateTimeInput {...control} bind:value={shift.end} />
						{/snippet}
					</Field>
					<Button
						variant="secondary"
						class="sm:mt-7 sm:self-start"
						aria-label="Remove shift {i + 1}"
						onclick={() => (rows = rows.filter(({ key }) => key !== shift.key))}
					>
						Remove
					</Button>
				</div>
			</Fieldset>
		{:else}
			<p class="text-muted-foreground">No shifts: one controller works the whole event.</p>
		{/each}
		<Button variant="secondary" onclick={add}>Add a shift</Button>

		{#if others.length > 0}
			<Fieldset legend="Use the same shifts for">
				<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
					{#each others as other (other.id)}
						<Checkbox label={other.name} name="positions" value={other.id} />
					{/each}
				</div>
			</Fieldset>
		{/if}

		{#if error}
			<Alert level="danger" title="Shifts not saved">{error}</Alert>
		{/if}
	</form>
	{#snippet actions()}
		<Button variant="secondary" onclick={() => (open = false)}>Cancel</Button>
		<Button type="submit" form="shifts-form" disabled={saving}>
			{saving ? 'Saving…' : 'Save shifts'}
		</Button>
	{/snippet}
</Modal>
