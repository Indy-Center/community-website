<script lang="ts">
	import { onMount } from 'svelte';
	import { Table, Th, Time } from '@indy-center/centerline-svelte';
	import type { EventPositionLogEntry } from '$lib/db/schema/events';

	type Person = { id: string; firstName: string; lastName: string; preferredName: string | null };

	type Props = {
		entries: (Pick<
			EventPositionLogEntry,
			| 'id'
			| 'positionId'
			| 'userId'
			| 'action'
			| 'byUserId'
			| 'createdAt'
			| 'shiftStart'
			| 'shiftEnd'
		> & { user: Person | null; by: Person | null })[];
		/** The position's name for a vNAS position ID, e.g. "Indianapolis Tower". */
		positionName: (positionId: string) => string;
	};

	let { entries, positionName }: Props = $props();

	const nameOf = (person: Person | null, fallback: string) =>
		person ? person.preferredName || `${person.firstName} ${person.lastName}` : fallback;

	// A controller who changed their own position signed up or withdrew; anyone else assigned them
	const what = (entry: Props['entries'][number]) => {
		const self = entry.byUserId === entry.userId;
		if (entry.action === 'selected') {
			return self ? 'Signed up' : `Assigned by ${nameOf(entry.by, 'a manager')}`;
		}
		return self ? 'Withdrew' : `Removed by ${nameOf(entry.by, 'a manager')}`;
	};

	// The date in the member's own zone. The server can't know it, so it draws the Zulu date until
	// the page loads, as Centerline's Time does.
	let zone: string | undefined = $state('UTC');
	onMount(() => {
		zone = undefined;
	});
	const dateOf = (at: Date) =>
		new Intl.DateTimeFormat(undefined, {
			weekday: 'short',
			day: 'numeric',
			month: 'short',
			year: 'numeric',
			timeZone: zone
		}).format(at);
</script>

{#if entries.length === 0}
	<p class="p-6 text-sm text-muted-foreground">
		Nobody has taken or given up a position since the log started.
	</p>
{:else}
	<Table>
		{#snippet caption()}Who took and gave up each position, newest first{/snippet}
		<thead>
			<tr>
				<Th scope="col">Date</Th>
				<Th scope="col">Time</Th>
				<Th scope="col">Position</Th>
				<Th scope="col">Controller</Th>
				<Th scope="col">Change</Th>
			</tr>
		</thead>
		<tbody>
			{#each entries as entry (entry.id)}
				<tr>
					<td>{dateOf(entry.createdAt)}</td>
					<td><Time value={entry.createdAt} /></td>
					<td>
						{positionName(entry.positionId)}
						{#if entry.shiftStart && entry.shiftEnd}
							<div class="text-muted-foreground">
								<Time value={entry.shiftStart} end={entry.shiftEnd} show="datetime" zone="zulu" />
							</div>
						{/if}
					</td>
					<td>{nameOf(entry.user, 'A removed member')}</td>
					<td class={entry.action === 'deselected' ? 'text-destructive' : 'text-success'}>
						{what(entry)}
					</td>
				</tr>
			{/each}
		</tbody>
	</Table>
{/if}
