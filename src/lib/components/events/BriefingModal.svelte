<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import {
		Alert,
		Button,
		Checkbox,
		DateTimeInput,
		Field,
		Input,
		Modal,
		Textarea
	} from '@indy-center/centerline-svelte';
	import { briefingLength, DISCORD_LIMIT, type BriefingSession } from '$lib/utils/briefing';

	type Props = {
		/**
		 * The event page's briefing data: what was last sent or saved as a draft, and the post's
		 * length before typing.
		 */
		briefing: {
			sent: boolean;
			draft: boolean;
			text: string;
			briefUrl: string;
			/** When and where controllers are briefed, if set. */
			session: BriefingSession | null;
			fixedLength: number;
		};
		open: boolean;
	};

	let { briefing, open = $bindable(false) }: Props = $props();

	// What was sent or drafted last, to edit; a fresh briefing otherwise
	let text = $state(briefing.text);
	let briefUrl = $state(briefing.briefUrl);
	let hasSession = $state(!!briefing.session);
	let sessionTime = $state(briefing.session?.time.toISOString());
	let sessionPlace = $state(briefing.session?.place ?? '');
	// Which button is working: saving the draft, or sending
	let busy = $state<'draft' | 'send' | null>(null);
	let error = $state<string>();
	let urlError = $state<string>();
	let timeError = $state<string>();
	let placeError = $state<string>();
	// Who the ping couldn't reach, once it's sent; null until then
	let missed = $state<string[] | null>(null);
	let sentNew = $state(false);
	let drafted = $state(false);

	// The title, start time and roster (each controller at their longest mention) are counted
	// already: the briefing gets the rest
	const session = $derived(
		hasSession && sessionTime ? { time: new Date(sessionTime), place: sessionPlace } : null
	);
	const left = $derived(DISCORD_LIMIT - briefingLength(briefing.fixedLength, text, session));
	const countText = $derived(
		left >= 0
			? `${left} ${left === 1 ? 'character' : 'characters'} left`
			: `${-left} ${left === -1 ? 'character' : 'characters'} too many`
	);
	// Said to screen readers only near the limit, so typing isn't read out key by key
	const announced = $derived(left <= 100 ? countText : '');

	const submit: SubmitFunction = ({ action }) => {
		const saving = action.search.includes('saveBriefingDraft');
		busy = saving ? 'draft' : 'send';
		error = undefined;
		urlError = timeError = placeError = undefined;
		missed = null;
		drafted = false;
		const firstSend = !briefing.sent;
		const failed = saving ? "The draft couldn't be saved." : "The briefing couldn't be sent.";

		return async ({ result, update }) => {
			busy = null;
			if (result.type === 'success') {
				if (saving) drafted = true;
				else {
					missed = (result.data?.briefing?.missed as string[] | undefined) ?? [];
					sentNew = firstSend;
				}
				await update({ reset: false });
			} else if (result.type === 'failure') {
				error = result.data?.briefing?.message ?? failed;
				const errors = result.data?.form?.errors;
				urlError = errors?.briefUrl?.[0];
				timeError = errors?.sessionTime?.[0];
				placeError = errors?.sessionPlace?.[0];
			} else if (result.type === 'error') {
				error = `${failed} Try again in a moment.`;
			}
		};
	};

	function onclose() {
		error = undefined;
		missed = null;
		drafted = false;
	}
</script>

<Modal bind:open title={briefing.sent ? 'Update briefing' : 'Send briefing'} size="lg" {onclose}>
	<form
		id="briefing-form"
		method="POST"
		action="?/sendBriefing"
		use:enhance={submit}
		class="flex flex-col gap-4"
	>
		<p class="text-muted-foreground">
			{#if briefing.sent}
				Changes edit the post in #controller-announcements without pinging anyone again.
			{:else}
				Larry posts this in #controller-announcements with the event's name, start time and roster,
				and pings each controller next to their position. Save a draft to keep working on it first:
				anyone on the events team can pick it up.
			{/if}
		</p>

		{#if error}
			<Alert level="danger">{error}</Alert>
		{/if}

		{#if drafted}
			<Alert level="success" title="Draft saved">Nothing is posted until someone sends it.</Alert>
		{/if}

		{#if missed}
			<Alert level="success" title={sentNew ? 'Briefing posted' : 'Briefing updated'}>
				{#if missed.length > 0}
					Named instead of pinged, because their Discord account isn't linked or isn't in the
					server: {missed.join(', ')}.
				{:else}
					Everyone on the roster is mentioned by their Discord account.
				{/if}
			</Alert>
		{/if}

		<Field label="Briefing">
			{#snippet children(control)}
				<Textarea
					{...control}
					name="text"
					rows={10}
					bind:value={text}
					aria-describedby={[control['aria-describedby'], 'briefing-count']
						.filter(Boolean)
						.join(' ')}
				/>
			{/snippet}
		</Field>
		<p
			id="briefing-count"
			class="-mt-2 text-sm {left < 0 ? 'font-semibold text-destructive' : 'text-muted-foreground'}"
		>
			{countText}
		</p>
		<p class="sr-only" aria-live="polite">{announced}</p>

		<!-- Shown in the post under the event's start -->
		<div>
			<Checkbox
				name="hasSession"
				label="Controllers are briefed before the event"
				bind:checked={hasSession}
			/>
			{#if hasSession}
				<div class="mt-2 grid grid-cols-1 gap-4 sm:grid-cols-2">
					<Field label="Briefing date and time" error={timeError} required>
						{#snippet children(control)}
							<DateTimeInput {...control} name="sessionTime" bind:value={sessionTime} />
						{/snippet}
					</Field>
					<Field
						label="Briefing location"
						hint="Such as a TeamSpeak or Discord channel."
						error={placeError}
						required
					>
						{#snippet children(control)}
							<Input {...control} name="sessionPlace" maxlength={100} bind:value={sessionPlace} />
						{/snippet}
					</Field>
				</div>
			{/if}
		</div>

		<Field
			label="Link to the brief"
			hint="Optional. Shown as an Open brief button under the post."
			error={urlError}
		>
			{#snippet children(control)}
				<Input {...control} type="url" name="briefUrl" bind:value={briefUrl} />
			{/snippet}
		</Field>
	</form>

	{#snippet actions()}
		<Button variant="secondary" onclick={() => (open = false)}>Close</Button>
		{#if !briefing.sent}
			<Button
				variant="secondary"
				type="submit"
				form="briefing-form"
				formaction="?/saveBriefingDraft"
				disabled={busy === 'send'}
				busy={busy === 'draft'}
				busyLabel="Saving"
			>
				Save draft
			</Button>
		{/if}
		<Button
			type="submit"
			form="briefing-form"
			disabled={left < 0 || busy === 'draft'}
			busy={busy === 'send'}
			busyLabel="Sending"
		>
			{briefing.sent ? 'Update briefing' : 'Send briefing'}
		</Button>
	{/snippet}
</Modal>
