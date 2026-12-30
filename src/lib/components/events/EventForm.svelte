<script lang="ts">
	import { superForm } from 'sveltekit-superforms';

	import type { SuperValidated, Infer } from 'sveltekit-superforms';
	import type { EventSchema } from '$lib/forms/events';
	import {
		BANNER_MAX_MB,
		EVENT_ROSTER_TYPES,
		EVENT_TYPES,
		getEventTypeConfig,
		isRosterTypeAllowed,
		LONG_EVENT_HOURS,
		longEventHours
	} from '$lib/config/events';
	import { Alert, Checkbox, Field, Input } from '@indy-center/centerline-svelte';
	import DateTimeInput from '$lib/components/forms/DateTimeInput.svelte';

	const { data }: { data: SuperValidated<Infer<EventSchema>> } = $props();

	const { form, errors, enhance, constraints } = superForm(data);

	// A warning, not an error: a long event is allowed, but often a mistyped date
	const longHours = $derived(longEventHours($form.startTime, $form.endTime));

	// The file chosen to upload, shown before it is saved
	let bannerFile = $state<string>();
	const bannerPreview = $derived(bannerFile ?? $form.bannerUrl);

	function chooseBanner(event: Event & { currentTarget: HTMLInputElement }) {
		const file = event.currentTarget.files?.[0];
		bannerFile = file && URL.createObjectURL(file);
	}

	$effect(() => {
		const shown = bannerFile;
		return () => {
			if (shown) URL.revokeObjectURL(shown);
		};
	});

	const eventTypeConfig = $derived.by(
		() =>
			getEventTypeConfig($form.type) ?? {
				allowedRosterTypes: EVENT_ROSTER_TYPES.map((type) => type.key)
			}
	);

	$effect(() => {
		if ($form.rosterType && !isRosterTypeAllowed($form.type, $form.rosterType)) {
			$form.rosterType = 'none';
		}
	});
</script>

<form method="POST" enctype="multipart/form-data" use:enhance>
	<div class="space-y-6">
		<!-- Basic Event Information -->
		<div class="space-y-4">
			<h2 class="text-lg font-semibold text-white">Event Details</h2>

			<div class="space-y-6">
				<!-- Event Name -->
				<div>
					<label for="name" class="mb-2 block text-sm font-medium text-gray-300"
						>Event Name {#if $errors.name}<span class="text-red-400">- {$errors.name}</span
							>{/if}</label
					>
					<input
						type="text"
						name="name"
						bind:value={$form.name}
						class="w-full rounded-lg border border-slate-600 bg-slate-700 px-4 py-2 text-white placeholder-gray-400 transition-colors focus:border-sky-500 focus:ring-2 focus:ring-sky-500 focus:outline-none"
						placeholder="Enter event name"
						aria-invalid={$errors.name ? 'true' : undefined}
						{...$constraints.name}
					/>
				</div>

				<!-- Event Times -->
				<div class="grid grid-cols-1 gap-6 sm:grid-cols-2">
					<DateTimeInput {form} {errors} {constraints} fieldName="startTime" label="Start Time" />
					<DateTimeInput {form} {errors} {constraints} fieldName="endTime" label="End Time" />
				</div>

				{#if longHours}
					<Alert level="caution" title="This event runs {longHours} hours">
						That's more than {LONG_EVENT_HOURS} hours. Check the start and end times before saving.
					</Alert>
				{/if}

				<!-- Event Classification -->
				<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
					<div>
						<label for="type" class="mb-2 block text-sm font-medium text-gray-300"
							>Event Type {#if $errors.type}<span class="text-red-400">- {$errors.type}</span
								>{/if}</label
						>
						<select
							name="type"
							bind:value={$form.type}
							class="w-full rounded-lg border border-slate-600 bg-slate-700 px-4 py-2 text-white transition-colors focus:border-sky-500 focus:ring-2 focus:ring-sky-500 focus:outline-none"
							aria-invalid={$errors.type ? 'true' : undefined}
							{...$constraints.type}
						>
							{#each EVENT_TYPES as type}
								<option value={type.key}>{type.label}</option>
							{/each}
						</select>
					</div>

					<div>
						<label for="rosterType" class="mb-2 block text-sm font-medium text-gray-300"
							>Roster Type {#if $errors.rosterType}<span class="text-red-400"
									>- {$errors.rosterType}</span
								>{/if}</label
						>
						<select
							name="rosterType"
							bind:value={$form.rosterType}
							class="w-full rounded-lg border border-slate-600 bg-slate-700 px-4 py-2 text-white transition-colors focus:border-sky-500 focus:ring-2 focus:ring-sky-500 focus:outline-none"
							aria-invalid={$errors.rosterType ? 'true' : undefined}
							{...$constraints.rosterType}
						>
							{#each eventTypeConfig?.allowedRosterTypes as rosterType}
								{@const rosterTypeConfig = EVENT_ROSTER_TYPES.find(
									(type) => type.key === rosterType
								)}
								<option value={rosterTypeConfig?.key}>{rosterTypeConfig?.label}</option>
							{/each}
						</select>
					</div>
				</div>

				<!-- With no roster to sign up on, controllers can be sent to book positions themselves -->
				{#if $form.rosterType === 'none'}
					<Checkbox
						name="bookingLink"
						bind:checked={$form.bookingLink}
						label="Let controllers book positions for this event"
					/>
				{/if}

				<!-- Description -->
				<div>
					<label for="description" class="mb-2 block text-sm font-medium text-gray-300"
						>Description {#if $errors.description}<span class="text-red-400"
								>- {$errors.description}</span
							>{/if}</label
					>
					<textarea
						name="description"
						bind:value={$form.description}
						rows="4"
						class="w-full resize-none rounded-lg border border-slate-600 bg-slate-700 px-4 py-2 text-white placeholder-gray-400 transition-colors focus:border-sky-500 focus:ring-2 focus:ring-sky-500 focus:outline-none"
						placeholder="Describe your event..."
						aria-invalid={$errors.description ? 'true' : undefined}
						{...$constraints.description}
					></textarea>
				</div>

				<!-- Banner: an uploaded image, or the URL of one hosted elsewhere -->
				<div class="space-y-4">
					{#if bannerPreview}
						<img
							src={bannerPreview}
							alt="The event's banner"
							class="max-h-64 rounded-lg border border-border object-contain"
						/>
					{/if}
					<Field
						label="Upload a banner"
						hint="A JPEG, PNG or WebP image of {BANNER_MAX_MB} MB or less. It replaces the banner below."
						error={bannerFile ? $errors.bannerUrl?.[0] : undefined}
					>
						{#snippet children(control)}
							<input
								{...control}
								type="file"
								name="banner"
								accept="image/jpeg,image/png,image/webp"
								onchange={chooseBanner}
								class="block w-full text-foreground file:mr-4 file:min-h-11 file:cursor-pointer file:rounded-lg file:border file:border-solid file:border-input file:bg-muted file:px-4 file:text-foreground"
							/>
						{/snippet}
					</Field>
					<Field
						label="Banner URL"
						hint="For an image hosted elsewhere."
						error={bannerFile ? undefined : $errors.bannerUrl?.[0]}
					>
						{#snippet children(control)}
							<Input
								{...control}
								type="url"
								name="bannerUrl"
								bind:value={() => $form.bannerUrl ?? '', (url) => ($form.bannerUrl = String(url))}
								placeholder="https://example.com/banner.jpg"
							/>
						{/snippet}
					</Field>
				</div>
			</div>
		</div>

		<!-- Submit Button -->
		<div class="flex justify-end border-t border-slate-600 pt-6">
			<button
				type="submit"
				class="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-6 py-3 text-sm font-medium text-white shadow-lg transition-all hover:bg-sky-700 hover:shadow-xl focus:ring-2 focus:ring-sky-500 focus:ring-offset-2 focus:ring-offset-slate-800 focus:outline-none"
			>
				Save Event
			</button>
		</div>
	</div>
</form>
