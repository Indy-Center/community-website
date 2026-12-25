<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll, goto, replaceState } from '$app/navigation';
	import { page } from '$app/stores';
	import Modal from '$lib/components/Modal.svelte';
	import Panel from '$lib/components/Panel.svelte';
	import IconAccountGroup from '~icons/mdi/account-group';
	import IconPlus from '~icons/mdi/plus';
	import IconAccount from '~icons/mdi/account';
	import IconClose from '~icons/mdi/close';
	import IconStar from '~icons/mdi/star';
	import IconPublish from '~icons/mdi/publish';
	import IconDraft from '~icons/mdi/publish-off';
	import IconArrowLeft from '~icons/mdi/arrow-left';
	import ActionToggle from '$lib/components/ActionToggle.svelte';
	import ControllerPicker from '$lib/components/events/ControllerPicker.svelte';
	import { credentialName } from '$lib/credentials';
	import BookingProblems from '$lib/components/events/BookingProblems.svelte';
	import EventPositionLog from '$lib/components/events/EventPositionLog.svelte';
	import IconHistory from '~icons/mdi/history';
	import IconSync from '~icons/mdi/calendar-sync';
	import IconClock from '~icons/mdi/clock-outline';
	import ShiftsModal from '$lib/components/events/ShiftsModal.svelte';
	import { MAX_BOOKING_HOURS } from '$lib/config/bookings';
	import ShiftPager from '$lib/components/events/ShiftPager.svelte';
	import {
		eventShifts,
		shiftOf,
		spanKey,
		zuluHours,
		type ShiftTimes,
		type Slot
	} from '$lib/utils/shifts';
	import {
		Alert,
		Button,
		Field,
		Modal as TrainingModal,
		Select,
		Time
	} from '@indy-center/centerline-svelte';
	import type { SubmitFunction } from '@sveltejs/kit';

	let { data, form } = $props();

	// One roster slot, for telling a position's shifts apart
	const slotKey = (positionId: string, shiftId: string | null | undefined) =>
		`${positionId}:${shiftId ?? ''}`;

	// Why the last assignment was refused, shown under that slot's picker
	let refused = $state<{ slot: string; message: string } | null>(null);

	// Putting a student on a position they aren't certified for, or changing who monitors them
	let training = $state<{ slot: Slot; userId: string } | null>(null);
	let trainingOpen = $state(false);
	let monitorUserId = $state('');
	let trainingError = $state<string>();
	let scheduling = $state(false);
	const student = $derived(data.users.find((user) => user.id === training?.userId));
	// Nobody monitors themselves
	const monitors = $derived(data.mentors.filter((mentor) => mentor.id !== training?.userId));

	function openTraining(slot: Slot, userId: string, monitor?: string | null) {
		training = { slot, userId };
		monitorUserId = monitor ?? '';
		trainingError = undefined;
		trainingOpen = true;
	}

	const assign: SubmitFunction = ({ formData }) => {
		const key = slotKey(String(formData.get('positionId')), String(formData.get('shiftId')));
		const slot = data.event.positions.find((p) => slotKey(p.position, p.shiftId) === key);
		refused = null;
		return async ({ result, update }) => {
			if (result.type === 'success') {
				await update({ reset: false });
			} else if (result.type === 'failure' && result.data?.needsMonitor && slot) {
				openTraining(slot, String(formData.get('userId')));
			} else if (result.type === 'failure' || result.type === 'error') {
				const message = result.type === 'failure' ? result.data?.error : undefined;
				refused = {
					slot: key,
					message: message ?? "The position couldn't be changed. Please try again."
				};
			}
		};
	};

	const scheduleTraining: SubmitFunction = () => {
		scheduling = true;
		trainingError = undefined;
		return async ({ result, update }) => {
			if (result.type === 'success') {
				await update({ reset: false });
				trainingOpen = false;
			} else if (result.type === 'failure' || result.type === 'error') {
				const message = result.type === 'failure' ? result.data?.error : undefined;
				trainingError = message ?? "The training couldn't be scheduled. Please try again.";
			}
			scheduling = false;
		};
	};

	const monitorName = (id: string) =>
		data.mentors.find((mentor) => mentor.id === id)?.name ?? 'a former mentor';

	let resyncing = $state(false);

	const { event, users, artccInformation } = data;

	let modal: Modal | null = $state(null);
	let selectedFacility: string | null = $state(artccInformation?.facility?.id || null);
	let selectedPositions: Set<string> = $state(new Set());

	// The position whose shifts are being edited
	let shiftsFor = $state<string | null>(null);
	let shiftsOpen = $state(false);
	function openShifts(positionId: string) {
		shiftsFor = positionId;
		shiftsOpen = true;
	}

	// The booking system refuses longer bookings, so a position held all event needs shifts
	const tooLongToBook =
		event.endTime.getTime() - event.startTime.getTime() > MAX_BOOKING_HOURS * 3600000;

	// Create local reactive state for positions
	let eventPositions = $state([...data.event.positions]);

	// Update local positions when data changes
	$effect(() => {
		eventPositions = [...data.event.positions];
	});

	// Each position once, with its shifts in order (or its one slot for the whole event)
	const rosterRows = $derived.by(() => {
		const rows = new Map<string, typeof eventPositions>();
		for (const slot of eventPositions) {
			rows.set(slot.position, [...(rows.get(slot.position) ?? []), slot]);
		}
		return [...rows].map(([position, slots]) => ({
			position,
			slots: slots.sort((a, b) => Number(a.shiftStart ?? 0) - Number(b.shiftStart ?? 0))
		}));
	});
	// A roster with shifts shows one at a time, as the event page does. The one picked is kept by its
	// hours, so it stays while shifts around it change; if it goes, the next one shows.
	const shifts = $derived(eventShifts(eventPositions));
	const isShift = (slot: Slot, shift: ShiftTimes) => {
		const own = shiftOf(slot);
		return !!own && spanKey(own) === spanKey(shift);
	};
	const filled = $derived(
		shifts.map((shift) => {
			const slots = eventPositions.filter((slot) => isShift(slot, shift));
			return { held: slots.filter(({ userId }) => userId).length, total: slots.length };
		})
	);
	const asked = eventShifts(data.event.positions)[Number($page.url.searchParams.get('shift')) - 1];
	let picked = $state<ShiftTimes | undefined>(asked);
	const shown = $derived.by(() => {
		const same = picked && shifts.findIndex((shift) => spanKey(shift) === spanKey(picked!));
		if (same !== undefined && same !== -1) return same;
		const from = picked?.start ?? new Date();
		const next = shifts.findIndex(({ end }) => end > from);
		return next === -1 ? Math.max(shifts.length - 1, 0) : next;
	});
	const shownShift = $derived(shifts.at(shown));
	function showShift(index: number) {
		picked = shifts[index];
		const address = new URL($page.url);
		address.searchParams.set('shift', String(index + 1));
		replaceState(address, $page.state);
	}

	// Each position's slot on the shown shift, or for the whole event; one that is on neither is left out
	const shownRows = $derived(
		rosterRows.flatMap(({ position, slots }) => {
			const slot = slots.find(
				(slot) => !shiftOf(slot) || (shownShift && isShift(slot, shownShift))
			);
			return slot ? [{ positionId: position, position: slot, count: slots.length }] : [];
		})
	);
	const anyUnsplit = $derived(eventPositions.some((slot) => !slot.shiftId));

	const getAllPositions = (facility: any): any[] => {
		let positions = [...facility.positions];
		facility.childFacilities?.forEach((child: any) => {
			positions = positions.concat(getAllPositions(child));
		});
		return positions;
	};

	const getFacilityOwnPositions = (facility: any): any[] => {
		return [...(facility.positions || [])];
	};

	const getMajorFacilities = () => {
		if (!artccInformation) return [];

		const facilities = [];

		// Add main facility
		const mainFacility = {
			...artccInformation.facility,
			isMainFacility: true
		};
		facilities.push(mainFacility);

		// Add only immediate child facilities (no recursion) and sort alphabetically
		if (artccInformation.facility.childFacilities) {
			const childFacilities = artccInformation.facility.childFacilities
				.map((child: any) => ({
					...child,
					isMainFacility: false
				}))
				.sort((a: any, b: any) => a.name.localeCompare(b.name));

			facilities.push(...childFacilities);
		}

		return facilities;
	};

	const getPositionsGroupedByFacility = (selectedFacility: any) => {
		if (!selectedFacility) return [];

		// For main facility, just return its own positions (filtered)
		if (selectedFacility.isMainFacility) {
			const filteredPositions = getFacilityOwnPositions(selectedFacility).filter(
				(pos) => !isPositionAlreadyAdded(getPositionId(pos))
			);

			return filteredPositions.length > 0
				? [
						{
							facility: selectedFacility,
							positions: filteredPositions
						}
					]
				: [];
		}

		// For child facilities, group positions by their source facility
		const groups = [];

		// Add the main facility's positions (filtered)
		const mainPositions = getFacilityOwnPositions(selectedFacility).filter(
			(pos) => !isPositionAlreadyAdded(getPositionId(pos))
		);
		if (mainPositions.length > 0) {
			groups.push({
				facility: selectedFacility,
				positions: mainPositions
			});
		}

		// Recursively add positions from child facilities (filtered)
		const addChildPositions = (facility: any) => {
			if (facility.childFacilities) {
				facility.childFacilities.forEach((child: any) => {
					const childPositions = getFacilityOwnPositions(child).filter(
						(pos) => !isPositionAlreadyAdded(getPositionId(pos))
					);
					if (childPositions.length > 0) {
						groups.push({
							facility: child,
							positions: childPositions
						});
					}
					addChildPositions(child);
				});
			}
		};

		addChildPositions(selectedFacility);
		return groups;
	};

	const getStarredPositions = (facility: any, isMainFacility: boolean = false): any[] => {
		const positions = isMainFacility
			? getFacilityOwnPositions(facility)
			: getAllPositions(facility);
		return positions.filter((pos) => pos.starred && !isPositionAlreadyAdded(getPositionId(pos)));
	};

	const addAllStarredPositions = (facility: any, isMainFacility: boolean = false) => {
		const starredPositions = getStarredPositions(facility, isMainFacility);
		starredPositions.forEach((pos) => {
			const positionId = pos.defaultCallsign || pos.id;
			selectedPositions.add(positionId);
		});
		selectedPositions = new Set(selectedPositions);
	};

	const addStarredPositionsForFacility = (facility: any) => {
		const starredPositions = getFacilityOwnPositions(facility).filter(
			(pos) => pos.starred && !isPositionAlreadyAdded(getPositionId(pos))
		);
		starredPositions.forEach((pos) => {
			const positionId = getPositionId(pos);
			selectedPositions.add(positionId);
		});
		selectedPositions = new Set(selectedPositions);
	};

	const togglePosition = (positionId: string) => {
		if (selectedPositions.has(positionId)) {
			selectedPositions.delete(positionId);
		} else {
			selectedPositions.add(positionId);
		}
		selectedPositions = new Set(selectedPositions);
	};

	const addSelectedPositions = async () => {
		if (selectedPositions.size === 0) return;

		const form = document.getElementById('add-positions-form') as HTMLFormElement;
		form.innerHTML = '';

		selectedPositions.forEach((positionId) => {
			const input = document.createElement('input');
			input.type = 'hidden';
			input.name = 'position';
			input.value = positionId;
			form.appendChild(input);
		});

		form.requestSubmit();
		selectedPositions.clear();
		selectedPositions = new Set(selectedPositions);
		modal?.close();
	};

	const getPositionId = (position: any): string => {
		return position.defaultCallsign || position.id;
	};

	const isPositionAlreadyAdded = (positionId: string): boolean => {
		return eventPositions.some((eventPos) => eventPos.position === positionId);
	};

	const getUserDisplayName = (user: any) => {
		return user?.preferredName || `${user?.firstName} ${user?.lastName}`;
	};

	// Get all positions from ARTCC data merged together
	const getAllPositionsFlat = () => {
		if (!artccInformation) return [];

		const allPositions: any[] = [];

		// Add main facility positions
		if (artccInformation.facility.positions) {
			allPositions.push(...artccInformation.facility.positions);
		}

		// Recursively add child facility positions
		const addChildPositions = (facility: any) => {
			if (facility.positions) {
				allPositions.push(...facility.positions);
			}
			if (facility.childFacilities) {
				facility.childFacilities.forEach(addChildPositions);
			}
		};

		artccInformation.facility.childFacilities?.forEach(addChildPositions);
		return allPositions;
	};

	const getPositionInfo = (positionId: string) => {
		const allPositions = getAllPositionsFlat();
		return allPositions.find((pos: any) => pos.id === positionId) || null;
	};

	const getPositionCallsign = (positionId: string) => {
		const posInfo = getPositionInfo(positionId);
		// If we have position info, return the callsign
		if (posInfo?.radioName) {
			return posInfo.radioName;
		}
		// Fallback for main facility positions that might use defaultCallsign
		if (posInfo?.defaultCallsign) {
			return posInfo.defaultCallsign;
		}
		// Final fallback to position ID
		return positionId;
	};

	const getPositionFrequency = (positionId: string) => {
		const posInfo = getPositionInfo(positionId);
		return posInfo?.frequency ? `${posInfo.frequency.toFixed(3)}` : 'N/A';
	};

	const getPositionType = (positionId: string) => {
		const posInfo = getPositionInfo(positionId);
		return posInfo?.positionType || 'Unknown';
	};

	const isPositionPrimary = (positionId: string) => {
		const posInfo = getPositionInfo(positionId);
		return posInfo?.isPrimary || false;
	};

	// "Indianapolis Tower · Local Control East", as the roster shows it
	const positionName = (positionId: string) => {
		const posInfo = getPositionInfo(positionId);
		if (!posInfo) return positionId;
		return [posInfo.radioName, posInfo.name].filter(Boolean).join(' · ');
	};
</script>

<!-- Takes away one shift, or with none given, the position and every shift it has -->
{#snippet remove(positionId: string, shiftId: string | null, label: string)}
	<form
		method="POST"
		action="?/removePosition"
		use:enhance={() =>
			async ({ result, update }) => {
				if (result.type === 'success') await update();
			}}
		class="inline"
	>
		<input type="hidden" name="position" value={positionId} />
		<input type="hidden" name="shiftId" value={shiftId ?? ''} />
		<button
			type="submit"
			class="inline-flex items-center gap-1 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm font-medium text-red-300 transition-colors hover:bg-red-500/20"
		>
			<IconClose class="h-4 w-4" />
			{label}
		</button>
	</form>
{/snippet}

<svelte:head>
	<title>Indy Center | {event?.name || 'Event'} - Positions</title>
</svelte:head>

<!-- Page Header -->
<div class="mb-8">
	<div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
		<div class="flex-1">
			<h1 class="mb-2 text-3xl font-bold text-white">{event?.name || 'Event'}</h1>
			<p class="text-slate-400">Manage event positions and assignments.</p>
		</div>
		<div class="flex flex-shrink-0 gap-3">
			<a
				href="/events/{event?.id}"
				class="inline-flex items-center gap-2 rounded-lg bg-slate-700 px-4 py-2.5 text-sm font-medium text-white shadow-lg transition-all hover:bg-slate-600 focus:ring-2 focus:ring-slate-500 focus:ring-offset-2 focus:ring-offset-gray-900 focus:outline-none"
			>
				<IconArrowLeft class="h-4 w-4" />
				Return to Event
			</a>
			<ActionToggle
				action="?/toggleRosterPublished"
				currentState={event.isRosterPublished}
				label={event.isRosterPublished ? 'Roster: Released' : 'Roster: Draft'}
				icon={event.isRosterPublished ? IconPublish : IconDraft}
				color={event.isRosterPublished ? 'green' : 'sky'}
			/>
			{#if data.canResync}
				<!-- Books whoever is missing from the booking calendar, and cancels leftovers -->
				<form
					method="POST"
					action="?/resyncBookings"
					use:enhance={() => {
						resyncing = true;
						return async ({ update }) => {
							await update({ reset: false });
							resyncing = false;
						};
					}}
				>
					<button
						type="submit"
						disabled={resyncing}
						title="Make the booking calendar match this roster"
						class="inline-flex items-center gap-2 rounded-lg bg-slate-700 px-4 py-2.5 text-sm font-medium text-white shadow-lg transition-all hover:bg-slate-600 focus:ring-2 focus:ring-slate-500 focus:ring-offset-2 focus:ring-offset-gray-900 focus:outline-none disabled:opacity-60"
					>
						<IconSync class="h-4 w-4" />
						{resyncing ? 'Resyncing…' : 'Resync Bookings'}
					</button>
				</form>
			{/if}
			<button
				onclick={() => modal?.open()}
				class="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2.5 text-sm font-medium text-white shadow-lg transition-all hover:bg-sky-700 focus:ring-2 focus:ring-sky-500 focus:ring-offset-2 focus:ring-offset-gray-900 focus:outline-none"
			>
				<IconPlus class="h-4 w-4" />
				Add Positions
			</button>
		</div>
	</div>
</div>

{#if form?.resync}
	<div class="mb-8">
		<Alert level={form.resync.level} title="Resync bookings">{form.resync.message}</Alert>
	</div>
{/if}

{#if data.bookingProblems.length > 0}
	<div class="mb-8">
		<!-- The dismiss action lives on the event page, beside the event's other actions -->
		<BookingProblems
			problems={data.bookingProblems}
			{event}
			dismissAction="/events/{event.id}?/dismissBookingProblems"
			resyncAction={data.canResync ? '?/resyncBookings' : undefined}
		/>
	</div>
{/if}

<!-- Position Requests Panel -->
{#if event.positionRequests && event.positionRequests.length > 0}
	<div class="mb-8">
		<Panel title="Position Requests" icon={IconAccount} mode="dark">
			<div class="divide-y divide-slate-700/60">
				{#each event.positionRequests as request}
					<div class="p-6 transition-colors hover:bg-slate-700/30">
						<div class="flex items-start justify-between">
							<div>
								<div class="font-medium text-white">
									{getUserDisplayName(request.user)} ({request.user?.operatingInitials})
								</div>
								<div class="mt-1 text-sm text-slate-400">
									{request.comments || 'No comments provided'}
								</div>
							</div>
							<div class="text-xs text-slate-500">
								{request.createdAt?.toLocaleDateString()}
							</div>
						</div>
					</div>
				{/each}
			</div>
		</Panel>
	</div>
{/if}

{#if tooLongToBook && anyUnsplit && event.rosterType !== 'none' && eventPositions.length > 0}
	<div class="mb-8">
		<Alert level="caution" title="Split long positions into shifts">
			This event runs over {MAX_BOOKING_HOURS} hours, the most the booking system takes. Controllers
			on a position with no shifts won't be booked.
		</Alert>
	</div>
{/if}

<!-- Event Positions Panel -->
<Panel title="Event Positions" icon={IconAccountGroup} mode="dark">
	{#key eventPositions.length}
		{#if eventPositions.length > 0}
			{#if shownShift}
				<div class="border-b border-slate-600 p-6">
					<div class="mx-auto max-w-xl">
						<ShiftPager {event} {shifts} {filled} current={shown} onchange={showShift} />
					</div>
					<p class="mt-3 text-center text-sm text-slate-400" aria-live="polite">
						<Time value={shownShift.start} end={shownShift.end} show="datetime" /><br />
						{zuluHours(shownShift)}
					</p>
				</div>
			{/if}
			<div class="overflow-hidden">
				<table class="w-full">
					<thead class="bg-slate-700/50">
						<tr class="border-b border-slate-600">
							<th
								class="px-6 py-4 text-left text-xs font-semibold tracking-wider text-slate-300 uppercase"
								>Position</th
							>
							<th
								class="px-6 py-4 text-left text-xs font-semibold tracking-wider text-slate-300 uppercase"
								>Requirements</th
							>
							<th
								class="px-6 py-4 text-left text-xs font-semibold tracking-wider text-slate-300 uppercase"
								>Assigned To</th
							>
							<th
								class="px-6 py-4 text-right text-xs font-semibold tracking-wider text-slate-300 uppercase"
								>Actions</th
							>
						</tr>
					</thead>
					<tbody class="divide-y divide-slate-700/60">
						{#each shownRows as { positionId, position, count } (positionId)}
							{@const shift = shiftOf(position)}
							<tr class="transition-colors hover:bg-slate-700/30">
								<!-- Position Info -->
								<td class="px-6 py-4 align-top">
									{#if true}
										{@const posInfo = getPositionInfo(position.position)}
										<div class="flex items-center gap-3">
											<div>
												<div class="text-lg font-semibold text-white">
													{posInfo?.radioName}
												</div>
												<div class="text-sm text-slate-400">
													{posInfo?.name}
												</div>
											</div>
											{#if isPositionPrimary(position.position)}
												<div
													class="rounded-full bg-amber-400/20 px-2 py-1 text-xs font-medium text-amber-300"
												>
													Primary
												</div>
											{/if}
										</div>
										<div class="mt-3 flex flex-wrap items-center gap-3">
											<Button
												variant="secondary"
												size="sm"
												aria-label="Shifts for {positionName(positionId)}"
												onclick={() => openShifts(positionId)}
											>
												<IconClock class="h-4 w-4" aria-hidden="true" />
												{shift ? 'Edit shifts' : 'Add shifts'}
											</Button>
											{#if count > 1}
												{@render remove(positionId, null, 'Remove all shifts')}
											{/if}
										</div>
									{/if}
								</td>

								<!-- Requirements -->
								<td class="px-6 py-4 align-top">
									<div class="text-sm">
										{#if position.requiredCertifications && position.requiredCertifications.length > 0}
											<div class="mb-2 flex flex-wrap gap-1">
												{#each position.requiredCertifications as cert}
													<span class="rounded bg-blue-500/20 px-2 py-1 text-xs text-blue-300"
														>{credentialName(data.credentials, cert)}</span
													>
												{/each}
											</div>
										{/if}
										{#if position.requiredEndorsements && position.requiredEndorsements.length > 0}
											<div class="flex flex-wrap gap-1">
												{#each position.requiredEndorsements as endorsement}
													<span class="rounded bg-purple-500/20 px-2 py-1 text-xs text-purple-300"
														>{credentialName(data.credentials, endorsement)}</span
													>
												{/each}
											</div>
										{:else if !position.requiredCertifications || position.requiredCertifications.length === 0}
											<span class="text-xs text-slate-500">None specified</span>
										{/if}
									</div>
								</td>

								<!-- Assignment -->
								<td class="px-6 py-4">
									{#if shifts.length > 0 && !shift}
										<div class="mb-2 text-sm text-slate-300">Whole event</div>
									{/if}
									<form
										method="POST"
										action="?/updateAssignment"
										use:enhance={assign}
										class="block"
									>
										<input type="hidden" name="positionId" value={position.position} />
										<input type="hidden" name="shiftId" value={position.shiftId ?? ''} />
										<ControllerPicker
											name="userId"
											{users}
											value={position.userId}
											onselect={(form) => form?.requestSubmit()}
										/>
									</form>
									{#if position.userId && position.monitorUserId}
										{@const { userId, monitorUserId: monitor } = position}
										<div class="mt-2 flex items-center gap-2 text-sm text-slate-400">
											<span>Training, monitored by {monitorName(monitor)}</span>
											{#if data.canScheduleTraining}
												<button
													type="button"
													class="text-sky-300 underline hover:text-sky-200"
													aria-label="Change who monitors {positionName(position.position)}"
													onclick={() => openTraining(position, userId, monitor)}
												>
													Change
												</button>
											{/if}
										</div>
									{/if}
									{#if refused?.slot === slotKey(position.position, position.shiftId)}
										<p class="mt-2 text-sm text-red-300" role="alert">{refused.message}</p>
									{/if}
								</td>

								<!-- Actions -->
								<td class="px-6 py-4 text-right">
									{@render remove(
										position.position,
										position.shiftId,
										count > 1 ? 'Remove shift' : 'Remove'
									)}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<div class="p-12 text-center">
				<div class="mb-4 flex justify-center">
					<div class="rounded-full bg-slate-700/50 p-4">
						<IconAccountGroup class="h-8 w-8 text-slate-400" />
					</div>
				</div>
				<h3 class="mb-2 text-lg font-medium text-white">No positions configured</h3>
				<p class="mb-6 text-slate-400">
					Add positions to this event to get started with controller assignments.
				</p>
				<button
					onclick={() => modal?.open()}
					class="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2.5 text-sm font-medium text-white shadow-lg transition-all hover:bg-sky-700"
				>
					<IconPlus class="h-4 w-4" />
					Add Positions
				</button>
			</div>
		{/if}
	{/key}
</Panel>

<!-- Position Log Panel -->
<div class="mt-8">
	<Panel title="Position Log" icon={IconHistory} mode="dark">
		<EventPositionLog entries={data.positionLog} {positionName} />
	</Panel>
</div>

{#if shiftsFor && shiftsOpen}
	{@const slots = data.event.positions.filter(({ position }) => position === shiftsFor)}
	<ShiftsModal
		bind:open={shiftsOpen}
		{event}
		position={{ id: shiftsFor, name: positionName(shiftsFor) }}
		{slots}
		others={rosterRows
			.filter(({ position }) => position !== shiftsFor)
			.map(({ position }) => ({ id: position, name: positionName(position) }))}
	/>
{/if}

<!-- A student on a position they aren't certified for needs a monitor -->
<TrainingModal bind:open={trainingOpen} title="Schedule as training">
	{#if training}
		<form
			id="training-form"
			method="POST"
			action="?/updateAssignment"
			use:enhance={scheduleTraining}
			class="space-y-4"
		>
			<input type="hidden" name="positionId" value={training.slot.position} />
			<input type="hidden" name="shiftId" value={training.slot.shiftId ?? ''} />
			<input type="hidden" name="userId" value={training.userId} />
			<p>
				{getUserDisplayName(student)} isn't certified for {positionName(training.slot.position)}. A
				mentor or instructor must monitor them, and it's booked as training instead of as an event.
			</p>
			{#if trainingError}
				<Alert level="danger" title="Not scheduled">{trainingError}</Alert>
			{/if}
			<Field label="Monitored by" hint="Each monitor can have one student at a time." required>
				{#snippet children(control)}
					<Select {...control} name="monitorUserId" bind:value={monitorUserId}>
						<option value="" disabled>Choose a mentor or instructor</option>
						{#each monitors as mentor (mentor.id)}
							<option value={mentor.id}>{mentor.name}</option>
						{/each}
					</Select>
				{/snippet}
			</Field>
		</form>
	{/if}
	{#snippet actions()}
		<Button variant="secondary" onclick={() => (trainingOpen = false)}>Cancel</Button>
		<Button type="submit" form="training-form" disabled={scheduling}>
			{scheduling ? 'Scheduling…' : 'Schedule training'}
		</Button>
	{/snippet}
</TrainingModal>

<!-- Enhanced Add Positions Modal -->
<Modal title="Add Positions" bind:this={modal}>
	<div class="flex h-[70vh] max-h-[600px] w-[90vw] max-w-[1000px]">
		<!-- Facility Sidebar -->
		<div
			class="flex w-1/2 flex-col {selectedFacility
				? 'border-r border-slate-600'
				: ''} bg-slate-800/60"
		>
			<div class="flex-1 overflow-y-auto p-6">
				<h3 class="mb-6 text-sm font-semibold tracking-wider text-slate-300 uppercase">
					Facilities
				</h3>

				<!-- Major Facilities Only -->
				{#each getMajorFacilities() as facility}
					<div class="mb-2">
						<div
							class="group flex items-start gap-2 rounded-lg p-3 transition-colors hover:bg-slate-600/50"
						>
							<button
								class="min-w-0 flex-1 text-left"
								onclick={() =>
									(selectedFacility = selectedFacility === facility.id ? null : facility.id)}
							>
								<span class="break-words text-white {facility.isMainFacility ? 'font-medium' : ''}"
									>{facility.name}</span
								>
								<div class="text-xs text-slate-400">
									{getStarredPositions(facility, facility.isMainFacility).length} starred positions
								</div>
							</button>
							<button
								type="button"
								class="flex-shrink-0 rounded bg-sky-500/20 p-1.5 text-sky-300 transition-colors hover:bg-sky-500/30"
								onclick={(e) => {
									e.stopPropagation();
									addAllStarredPositions(facility, facility.isMainFacility);
								}}
							>
								<IconPlus class="h-4 w-4" />
							</button>
						</div>
					</div>
				{/each}

				{#if !selectedFacility}
					<div class="mt-8 text-center">
						<div class="mb-4 flex justify-center">
							<div class="rounded-full bg-slate-700/50 p-4">
								<IconAccountGroup class="h-8 w-8 text-slate-400" />
							</div>
						</div>
						<p class="text-slate-400">Select a facility to view positions</p>
					</div>
				{/if}
			</div>
		</div>

		<!-- Position Grid -->
		{#if selectedFacility}
			<div class="flex w-1/2 flex-col bg-slate-700/50">
				<div class="flex-1 overflow-y-auto p-6">
					{#if true}
						{@const facility = getMajorFacilities().find((f) => f.id === selectedFacility)}

						{#if facility}
							<h3 class="mb-4 text-lg font-semibold text-white">{facility.name}</h3>

							{#each getPositionsGroupedByFacility(facility) as group}
								{#if !facility.isMainFacility}
									<div class="mb-4">
										<div
											class="mb-3 flex items-center justify-between border-b border-slate-600 pb-2"
										>
											<h4 class="text-sm font-medium tracking-wider text-slate-300 uppercase">
												{group.facility.name}
											</h4>
											{#if group.positions.some((pos) => pos.starred)}
												<button
													type="button"
													class="flex-shrink-0 rounded bg-sky-500/20 p-1.5 text-sky-300 transition-colors hover:bg-sky-500/30"
													onclick={(e) => {
														e.stopPropagation();
														addStarredPositionsForFacility(group.facility);
													}}
													title="Add all starred positions from {group.facility.name}"
												>
													<IconPlus class="h-4 w-4" />
												</button>
											{/if}
										</div>
										<div class="grid gap-3">
											{#each group.positions as position}
												{@const positionId = getPositionId(position)}
												<div
													class="flex items-center justify-between rounded-lg border p-2.5 transition-all {selectedPositions.has(
														positionId
													)
														? 'border-sky-500 bg-sky-500/10'
														: 'border-slate-600 bg-slate-700/30 hover:bg-slate-700/50'}"
												>
													<div class="flex min-w-0 flex-1 items-center gap-3">
														<div class="min-w-0">
															<div class="flex items-center gap-1.5">
																<span class="font-mono text-sm font-semibold text-white"
																	>{position.radioName}</span
																>
																{#if position.starred}
																	<IconStar class="h-3 w-3 flex-shrink-0 text-yellow-400" />
																{/if}
															</div>
															<div class="truncate text-xs text-slate-400">{position.name}</div>
														</div>
													</div>
													<button
														type="button"
														class="flex-shrink-0 rounded px-2 py-1 text-xs font-medium transition-colors {selectedPositions.has(
															positionId
														)
															? 'border border-red-500/30 bg-red-500/20 text-red-300 hover:bg-red-500/30'
															: 'border border-sky-500/30 bg-sky-500/20 text-sky-300 hover:bg-sky-500/30'}"
														onclick={() => togglePosition(positionId)}
													>
														{selectedPositions.has(positionId) ? '−' : '+'}
													</button>
												</div>
											{/each}
										</div>
									</div>
								{:else}
									<div class="grid gap-3">
										{#each group.positions as position}
											{@const positionId = getPositionId(position)}
											<div
												class="flex items-center justify-between rounded-lg border p-2.5 transition-all {selectedPositions.has(
													positionId
												)
													? 'border-sky-500 bg-sky-500/10'
													: 'border-slate-600 bg-slate-700/30 hover:bg-slate-700/50'}"
											>
												<div class="flex min-w-0 flex-1 items-center gap-3">
													<div class="min-w-0">
														<div class="flex items-center gap-1.5">
															<span class="font-mono text-sm font-semibold text-white"
																>{position.radioName}</span
															>
															{#if position.starred}
																<IconStar class="h-3 w-3 flex-shrink-0 text-yellow-400" />
															{/if}
														</div>
														<div class="truncate text-xs text-slate-400">{position.name}</div>
													</div>
												</div>
												<button
													type="button"
													class="flex-shrink-0 rounded px-2 py-1 text-xs font-medium transition-colors {selectedPositions.has(
														positionId
													)
														? 'border border-red-500/30 bg-red-500/20 text-red-300 hover:bg-red-500/30'
														: 'border border-sky-500/30 bg-sky-500/20 text-sky-300 hover:bg-sky-500/30'}"
													onclick={() => togglePosition(positionId)}
												>
													{selectedPositions.has(positionId) ? '−' : '+'}
												</button>
											</div>
										{/each}
									</div>
								{/if}
							{/each}
						{/if}
					{/if}
				</div>
			</div>
		{/if}
	</div>

	<!-- Modal Footer -->
	<div
		class="flex items-center justify-between border-t border-slate-600 bg-slate-800/80 px-6 py-4"
	>
		<div class="text-sm text-slate-400">
			{selectedPositions.size} position{selectedPositions.size !== 1 ? 's' : ''} selected
		</div>
		<button
			type="button"
			onclick={addSelectedPositions}
			class="rounded-lg px-4 py-2 text-sm font-medium transition-colors {selectedPositions.size ===
			0
				? 'cursor-not-allowed bg-slate-600 text-slate-400'
				: 'bg-sky-600 text-white hover:bg-sky-700'}"
			disabled={selectedPositions.size === 0}
		>
			Add {selectedPositions.size} Position{selectedPositions.size !== 1 ? 's' : ''}
		</button>
	</div>

	<form
		id="add-positions-form"
		method="POST"
		action="?/addPosition"
		use:enhance={({ formData }) => {
			const newPositions = formData.getAll('position') as string[];

			return async ({ result, update }) => {
				if (result.type === 'success') {
					// Manually add new positions to local state
					const positionsToAdd = newPositions.map((position) => ({
						position,
						eventId: event.id,
						userId: null,
						monitorUserId: null,
						shiftId: null,
						shiftStart: null,
						shiftEnd: null,
						user: null,
						requiredCertifications: [],
						requiredEndorsements: [],
						createdAt: new Date(),
						updatedAt: new Date()
					}));

					eventPositions = [...eventPositions, ...positionsToAdd];
					await update();
				}
			};
		}}
		class="hidden"
	></form>
</Modal>
