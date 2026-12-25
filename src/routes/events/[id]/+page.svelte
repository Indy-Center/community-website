<script lang="ts">
	import { enhance } from '$app/forms';
	import { replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import IconClock from '~icons/mdi/clock-outline';
	import IconPublish from '~icons/mdi/publish';
	import IconDraft from '~icons/mdi/publish-off';
	import IconEdit from '~icons/mdi/pencil';
	import IconTextLong from '~icons/mdi/text-long';
	import IconAccountGroup from '~icons/mdi/account-group';
	import IconPlus from '~icons/mdi/plus';
	import IconCheck from '~icons/mdi/check';
	import ImageWithFallback from '$lib/components/ui/ImageWithFallback.svelte';
	import IconClose from '~icons/mdi/close';
	import Panel from '$lib/components/Panel.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import EventDetailsPanel from '$lib/components/events/EventDetailsPanel.svelte';
	import AddToCalendarDropdown from '$lib/components/events/AddToCalendarDropdown.svelte';
	import DeleteButton from '$lib/components/forms/DeleteButton.svelte';
	import { canManageEvents, isEventSignupProhibited } from '$lib/utils/permissions.js';
	import ActionToggle from '$lib/components/ActionToggle.svelte';
	import { isSignUpClosed } from '$lib/utils/events.js';
	import { supportsRosters } from '$lib/config/events';
	import type { VnasFacilityPosition } from '$lib/types/vnas.js';
	import { Button } from '@indy-center/centerline-svelte';
	import { bookingHref } from '$lib/utils/bookings';
	import IconHeadset from '~icons/mdi/headset';
	import IconBullhorn from '~icons/mdi/bullhorn-outline';
	import BriefingModal from '$lib/components/events/BriefingModal.svelte';
	import EventBookings from '$lib/components/events/EventBookings.svelte';
	import BookingProblems from '$lib/components/events/BookingProblems.svelte';
	import { Alert, Time } from '@indy-center/centerline-svelte';
	import {
		eventShifts,
		hoursOverlap,
		shiftOf,
		slotHours,
		spanKey,
		zuluHours,
		type ShiftTimes,
		type Slot
	} from '$lib/utils/shifts';
	import ShiftPager from '$lib/components/events/ShiftPager.svelte';
	import { LONG_EVENT_HOURS, longEventHours } from '$lib/config/events';

	const { data } = $props();
	const { event, artccInformation, user, userId } = data;

	// With no roster, controllers may be sent to book positions for the event's hours. Signed-out
	// visitors get the link too, since they may be controllers: /bookings has them sign in.
	const showBookingLink = data.takesBookings && (!user || user.membership === 'controller');

	let positionRequestModal: Modal | null = $state(null);
	let briefingOpen = $state(false);
	// Why the server refused a sign-up (or giving one up) or a position request
	let signUpError = $state('');
	let requestError = $state('');
	const refusal = (data?: Record<string, unknown>) =>
		typeof data?.error === 'string' ? data.error : 'Something went wrong. Please try again.';
	// Managers are warned when one controller would work a position too long: one with no shifts, on a
	// long event. Split into shifts, an event can run as long as it likes.
	const longHours = $derived(
		supportsRosters(event.type) && event.rosterType !== 'none'
			? Math.max(
					0,
					...event.positions.map((slot) => {
						const { startTime, endTime } = slotHours(slot, event);
						return longEventHours(startTime, endTime) ?? 0;
					})
				)
			: 0
	);

	// Check if user has controller membership (for position sign-ups)
	const hasControllerAccess = $derived(user?.membership === 'controller');

	// Check if user is prohibited from signing up
	const isSignupProhibited = $derived(isEventSignupProhibited(data?.roles));

	/**
	 * Position sorting puts the positions in order of Approach > Tower > Ground > Delivery > Ramp/Other
	 * @param positions
	 */
	function sortPositions(positions: VnasFacilityPosition[] = []) {
		// Sorting positions by type and callsign
		// We have to do a partial callsign match because VnasPosition doesn't tell us.
		// These are the suffixes to look for
		const SORT_ORDER = ['APP', 'TWR', 'GND', 'DEL', 'RMP'];

		return positions.sort((a, b) => {
			const aIndex = SORT_ORDER.indexOf(a.callsign.slice(-3).toUpperCase());
			const bIndex = SORT_ORDER.indexOf(b.callsign.slice(-3).toUpperCase());

			// Sort them alphabetically if they are the same type of position
			if (aIndex === bIndex) {
				return a.callsign.localeCompare(b.callsign);
			}

			return aIndex - bIndex;
		});
	}

	// Get all positions from ARTCC data merged together
	const getAllPositionsFlat = () => {
		if (!artccInformation) return [];

		const allPositions: any[] = [];

		// Add main facility positions
		if (artccInformation.facility.positions) {
			allPositions.push(...sortPositions(artccInformation.facility.positions));
		}

		// Recursively add child facility positions
		const addChildPositions = (facility: any) => {
			if (facility.positions) {
				allPositions.push(...sortPositions(facility.positions));
			}
			if (facility.childFacilities) {
				facility.childFacilities.forEach(addChildPositions);
			}
		};

		artccInformation.facility.childFacilities?.forEach(addChildPositions);

		return sortPositions(allPositions);
	};

	// Get position info from ARTCC data by searching the database ID
	const getPositionInfo = (positionId: string) => {
		const allPositions = getAllPositionsFlat();
		return allPositions.find((pos: any) => pos.id === positionId) || null;
	};

	// The load works the name out (memberName), honouring VATUSA name privacy
	const getUserDisplayName = (user: { name: string }) => user.name;

	// Group positions by facility
	const groupPositionsByFacility = (positions: any[]) => {
		if (!artccInformation) {
			return [{ facilityName: 'Positions', positions }];
		}

		const groups: { [key: string]: { facilityName: string; positions: any[] } } = {};

		const findPositionFacility = (
			positionId: string,
			facility: any,
			facilityName: string
		): string => {
			// Check if position exists in this facility
			const found = facility.positions?.some(
				(pos: any) => pos.defaultCallsign === positionId || pos.id === positionId
			);

			if (found) return facilityName;

			// Check child facilities
			for (const child of facility.childFacilities || []) {
				const childResult = findPositionFacility(positionId, child, child.name);
				if (childResult !== 'Unknown') return childResult;
			}

			return 'Unknown';
		};

		positions.forEach((position) => {
			const facilityName = findPositionFacility(
				position.position,
				artccInformation.facility,
				artccInformation.facility.name
			);

			if (!groups[facilityName]) {
				groups[facilityName] = { facilityName, positions: [] };
			}
			groups[facilityName].positions.push(position);
		});

		// Sort positions within each facility group using the actual VnasPosition data
		const sortedGroups = Object.values(groups).map((group) => ({
			...group,
			positions: group.positions.sort((a, b) => {
				const aVnasPos = getPositionInfo(a.position);
				const bVnasPos = getPositionInfo(b.position);

				if (!aVnasPos || !bVnasPos) {
					return 0; // Keep original order if position data not found
				}

				// First, sort by position type
				const SORT_ORDER = ['APP', 'TWR', 'GND', 'DEL', 'RMP'];
				const aCallsign = aVnasPos.defaultCallsign || aVnasPos.callsign || '';
				const bCallsign = bVnasPos.defaultCallsign || bVnasPos.callsign || '';
				const aType = aCallsign.slice(-3).toUpperCase();
				const bType = bCallsign.slice(-3).toUpperCase();
				const aIndex = SORT_ORDER.indexOf(aType);
				const bIndex = SORT_ORDER.indexOf(bType);

				if (aIndex !== bIndex) {
					return aIndex - bIndex;
				}

				// Then sort by starred status (starred positions first within same type)
				const aStarred = (aVnasPos as any).starred || false;
				const bStarred = (bVnasPos as any).starred || false;
				if (aStarred !== bStarred) {
					return bStarred ? 1 : -1; // starred positions come first
				}

				// Finally, sort alphabetically
				return aCallsign.localeCompare(bCallsign);
			})
		}));

		return sortedGroups;
	};

	// Whether the member holds a position at the same time as this one
	const busyDuring = (slot: Slot) =>
		event.positions.some(
			(held) =>
				held.userId === user?.id && hoursOverlap(slotHours(held, event), slotHours(slot, event))
		);

	// A roster with shifts shows one at a time. The address keeps which, so it is still there after
	// signing up; it starts at the shift on now, or the next one.
	const shifts = eventShifts(event.positions);
	const asked = Number(page.url.searchParams.get('shift')) - 1;
	const upNext = shifts.findIndex(({ end }) => end > new Date());
	let shown = $state(shifts[asked] ? asked : Math.max(upNext, 0));
	function showShift(index: number) {
		shown = index;
		const address = new URL(page.url);
		address.searchParams.set('shift', String(index + 1));
		replaceState(address, page.state);
	}

	const positionsOn = (shift: ShiftTimes) =>
		event.positions.filter((slot) => {
			const own = shiftOf(slot);
			return own && spanKey(own) === spanKey(shift);
		});
	// Positions with no shifts, held for the whole event
	const allEvent = event.positions.filter((slot) => !shiftOf(slot));
	const filled = shifts.map((shift) => {
		const slots = positionsOn(shift);
		return { held: slots.filter(({ user }) => user).length, total: slots.length };
	});
</script>

<!-- Who holds a slot, or how to take it -->
{#snippet assignment(position: (typeof event.positions)[number])}
	<div class="flex items-center gap-3">
		{#if position.user}
			<!-- Position is assigned -->
			<div class="text-right">
				<div class="font-medium text-white">
					{getUserDisplayName(position.user)}
				</div>
				{#if position.monitor}
					<div class="text-sm text-slate-400">
						Training, monitored by {getUserDisplayName(position.monitor)}
					</div>
				{/if}
			</div>
			{#if !isSignUpClosed(event) && hasControllerAccess && event.rosterType === 'open' && position.userId === userId}
				<!-- User can unassign themselves -->
				<form
					method="POST"
					action="?/unassignFromPosition"
					use:enhance={() => {
						signUpError = '';
						return async ({ result }) => {
							if (result.type === 'success') {
								window.location.reload();
							} else if (result.type === 'failure') {
								signUpError = refusal(result.data);
							}
						};
					}}
				>
					<input type="hidden" name="position" value={position.position} />
					<input type="hidden" name="shiftId" value={position.shiftId ?? ''} />
					<button
						type="submit"
						aria-label="Give up this position"
						class="rounded border border-red-500/30 bg-red-500/20 px-3 py-1 text-xs text-red-300 hover:bg-red-500/30"
					>
						<IconClose class="h-3 w-3" />
					</button>
				</form>
			{/if}
		{:else if hasControllerAccess && !isSignupProhibited && event.rosterType === 'open' && !isSignUpClosed(event) && !busyDuring(position)}
			{#if data.certifiedPositions.includes(position.position)}
				<!-- Open position for sign-up -->
				<form
					method="POST"
					action="?/signUpForPosition"
					use:enhance={() => {
						signUpError = '';
						return async ({ result }) => {
							if (result.type === 'success') {
								window.location.reload();
							} else if (result.type === 'failure') {
								signUpError = refusal(result.data);
							}
						};
					}}
				>
					<input type="hidden" name="position" value={position.position} />
					<input type="hidden" name="shiftId" value={position.shiftId ?? ''} />
					<button
						type="submit"
						class="rounded border border-sky-500/30 bg-sky-500/20 px-4 py-2 text-sm font-medium text-sky-300 hover:bg-sky-500/30"
					>
						<IconPlus class="mr-1 inline h-4 w-4" />
						Sign Up
					</button>
				</form>
			{:else}
				<div class="text-sm text-slate-400">Not certified</div>
			{/if}
		{:else}
			<!-- Position unassigned, no access or assigned roster -->
			<div class="text-sm text-slate-500">Unassigned</div>
		{/if}
	</div>
{/snippet}

<!-- Positions by facility, each with who holds it -->
{#snippet roster(slots: typeof event.positions)}
	{#each groupPositionsByFacility(slots) as facilityGroup}
		<div class="mb-6 last:mb-0">
			<!-- Facility Header -->
			<div class="mb-4 border-b border-slate-600 pb-2">
				<h3 class="text-sm font-semibold tracking-wider text-slate-300 uppercase">
					{facilityGroup.facilityName}
				</h3>
			</div>

			<!-- Positions in this facility -->
			<div class="grid gap-3">
				{#each facilityGroup.positions as position (position.position)}
					<div class="flex items-center justify-between rounded-lg bg-slate-700/30 p-4">
						<div class="flex-1">
							<div class="font-semibold text-white">
								{getPositionInfo(position.position)?.radioName}
							</div>
							<div class="text-sm text-slate-400">
								{getPositionInfo(position.position)?.name}
							</div>
						</div>
						{@render assignment(position)}
					</div>
				{/each}
			</div>
		</div>
	{/each}
{/snippet}

<svelte:head>
	<title>Indy Center | {event?.name || 'Event'}</title>
</svelte:head>

{#if event}
	<!-- Event Header -->
	<div class="mb-8">
		<div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
			<div class="flex-1">
				<h1 class="mb-3 text-3xl font-bold text-white">{event.name}</h1>
			</div>

			<div class="flex flex-shrink-0 flex-wrap gap-3">
				{#if showBookingLink}
					<Button href={bookingHref(event.startTime, event.endTime)}>
						<IconHeadset class="h-4 w-4" aria-hidden="true" />
						Book a Position
					</Button>
				{/if}
				<AddToCalendarDropdown {event} />

				<!-- Action Buttons (if user has permissions) -->
				{#if canManageEvents(data?.roles)}
					<ActionToggle
						action="?/togglePublish"
						currentState={event.isPublished}
						label={event.isPublished ? 'Published' : 'Draft'}
						icon={event.isPublished ? IconPublish : IconDraft}
						color="green"
					/>

					{#if supportsRosters(event.type) && event.rosterType !== 'none'}
						<a
							href="/events/{event.id}/positions"
							class="inline-flex items-center gap-2 rounded-lg bg-slate-700 px-4 py-2.5 text-sm font-medium text-white shadow-lg transition-all hover:bg-slate-600 focus:ring-2 focus:ring-sky-500 focus:ring-offset-2 focus:ring-offset-gray-900 focus:outline-none"
						>
							<IconAccountGroup class="h-4 w-4" />
							Edit Positions
						</a>

						<!-- An ended event's post stays as it was -->
						{#if data.briefing && event.endTime > new Date()}
							<Button variant="secondary" onclick={() => (briefingOpen = true)}>
								<IconBullhorn class="h-4 w-4" aria-hidden="true" />
								{data.briefing.sent
									? 'Update briefing'
									: data.briefing.draft
										? 'Briefing draft'
										: 'Send briefing'}
							</Button>
						{/if}
					{/if}

					<a
						href="/events/{event.id}/edit"
						class="inline-flex items-center gap-2 rounded-lg bg-slate-700 px-4 py-2.5 text-sm font-medium text-white shadow-lg transition-all hover:bg-slate-600 focus:ring-2 focus:ring-sky-500 focus:ring-offset-2 focus:ring-offset-gray-900 focus:outline-none"
					>
						<IconEdit class="h-4 w-4" />
						Edit Event
					</a>

					<DeleteButton />
				{/if}
			</div>
		</div>
	</div>

	{#if canManageEvents(data?.roles) && (longHours > 0 || data.bookingProblems.length > 0)}
		<div class="mb-8 flex flex-col gap-4">
			{#if longHours > 0}
				<Alert level="caution" title="Some positions run {longHours} hours">
					That's more than {LONG_EVENT_HOURS} hours for one controller. Split them into shifts on Edit
					Positions, or check the event's start and end times.
				</Alert>
			{/if}
			<BookingProblems
				event={data.event}
				problems={data.bookingProblems}
				dismissAction="?/dismissBookingProblems"
				resyncAction="/events/{data.event.id}/positions?/resyncBookings"
			/>
		</div>
	{/if}

	<!-- Banner and Event Information -->
	<div class="mb-8 grid grid-cols-1 gap-8 lg:grid-cols-2">
		<!-- Event Banner -->
		<div
			class="overflow-hidden rounded-2xl border border-slate-700/60 bg-slate-800/60 backdrop-blur-sm"
		>
			<ImageWithFallback
				src={event.bannerUrl}
				alt="{event.name} banner"
				class="h-64 w-full object-cover sm:h-80 lg:h-full"
				fallbackClass="h-64 w-full sm:h-80 lg:h-full bg-gradient-to-br from-slate-700 via-slate-800 to-slate-900"
			/>
		</div>

		<!-- Event Information -->
		<EventDetailsPanel {event} />
	</div>

	<!-- Description and Positions -->
	<div
		class="grid grid-cols-1 gap-8 {data.takesBookings ||
		(supportsRosters(event.type) && event.rosterType !== 'none')
			? 'lg:grid-cols-2'
			: ''}"
	>
		<!-- Event Description -->
		<Panel title="Event Details" icon={IconTextLong} mode="dark">
			<div class="p-8">
				<div class="prose max-w-none prose-invert">
					<p class="leading-relaxed whitespace-pre-line text-slate-300">{event.description}</p>
				</div>
			</div>
		</Panel>

		<!-- What controllers have booked during an event with no roster -->
		{#if data.takesBookings}
			<EventBookings
				bookings={data.bookedPositions}
				showDates={event.endTime.getTime() - event.startTime.getTime() > 24 * 3600000}
			/>
		{/if}

		<!-- Event Positions -->
		{#if supportsRosters(event.type) && event.rosterType !== 'none'}
			<Panel title="Event Positions" icon={IconAccountGroup} mode="dark">
				<!-- Roster is Released! or the event is still in draft -->
				{#if event.isRosterPublished}
					<!-- Published Roster -->
					{#if event.positions && event.positions.length > 0}
						<div class="p-6">
							{#if signUpError}
								<div class="mb-6">
									<Alert level="danger" title="Your sign-up wasn't changed">{signUpError}</Alert>
								</div>
							{/if}
							{#if shifts.length === 0}
								{@render roster(event.positions)}
							{:else}
								{#if allEvent.length > 0}
									<div class="mb-6">
										<h3 class="mb-3 font-medium text-white">Whole event</h3>
										{@render roster(allEvent)}
									</div>
								{/if}
								{@const shift = shifts[shown]}
								<ShiftPager {event} {shifts} {filled} current={shown} onchange={showShift} />
								<p class="mt-3 mb-6 text-center text-sm text-slate-400" aria-live="polite">
									<Time value={shift.start} end={shift.end} show="datetime" /><br />
									{zuluHours(shift)}
								</p>
								{@render roster(positionsOn(shift))}
							{/if}
						</div>
					{:else}
						<div class="p-8 text-center">
							<div class="text-slate-400">No positions configured for this event.</div>
						</div>
					{/if}
					<!-- Assigned Roster (not released yet) -->
				{:else if event.rosterType === 'assigned'}
					{#if data.canRequest}
						<!-- Request submission section for controllers -->
						<div class="p-8 text-center">
							{#if event.positionRequests && event.positionRequests.some((req) => req.userId === userId)}
								<!-- User already has a request -->
								<div class="rounded-lg border border-yellow-500/30 bg-yellow-500/10 p-4">
									<div class="font-medium text-yellow-300">Request Submitted</div>
									<div class="mt-1 text-sm text-slate-400">
										You have already submitted a position request for this event.
									</div>
								</div>
							{:else}
								<!-- User can submit a request -->
								<div class="mb-4">
									<h3 class="text-lg font-medium text-white">Position Requests</h3>
									<p class="text-slate-400">Request to be assigned a position for this event.</p>
								</div>
								<button
									onclick={() => positionRequestModal?.open()}
									class="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-sky-700"
								>
									<IconPlus class="h-4 w-4" />
									Request Position
								</button>
							{/if}
						</div>

						{#if event.positionRequests && event.positionRequests.length > 0}
							<!-- Show existing position requests below submission section -->
							<div class="border-t border-slate-700/60">
								<div class="px-6 pt-3 pb-1">
									<h4 class="text-xs font-semibold tracking-wider text-slate-400 uppercase">
										Current Requests
									</h4>
								</div>
								<div class="divide-y divide-slate-700/60">
									{#each event.positionRequests as request}
										<div class="px-6 py-4 transition-colors hover:bg-slate-700/30">
											<div class="flex items-start justify-between">
												<div>
													<div class="font-medium text-white">
														{getUserDisplayName(request.user)} ({request.user.operatingInitials})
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
							</div>
						{/if}
					{:else}
						<!-- No controller access -->
						<div class="p-8 text-center">
							<div class="text-slate-400">
								Position requests are available for certified controllers only.
							</div>
						</div>
					{/if}
				{:else}
					<div class="p-8 text-center">
						<div class="text-slate-400">The roster is not yet released.</div>
					</div>
				{/if}
			</Panel>
		{/if}
	</div>
{:else}
	<!-- Event Not Found -->
	<div class="py-12 text-center">
		<div class="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-slate-700">
			<IconClock class="h-8 w-8 text-gray-400" />
		</div>
		<h1 class="mb-2 text-2xl font-bold text-white">Event Not Found</h1>
		<p class="mb-6 text-gray-400">
			The event you're looking for doesn't exist or has been removed.
		</p>
	</div>
{/if}

{#if data.briefing}
	<BriefingModal briefing={data.briefing} bind:open={briefingOpen} />
{/if}

<!-- Position Request Modal -->
<Modal title="Request Position" bind:this={positionRequestModal}>
	<div class="w-[500px] max-w-[90vw]">
		<form
			method="POST"
			action="?/requestPosition"
			use:enhance={() => {
				requestError = '';
				return async ({ result }) => {
					if (result.type === 'success') {
						positionRequestModal?.close();
						window.location.reload();
					} else if (result.type === 'failure') {
						requestError = refusal(result.data);
					}
				};
			}}
		>
			<div class="px-6 py-4">
				{#if requestError}
					<div class="mb-4">
						<Alert level="danger" title="Your request wasn't sent">{requestError}</Alert>
					</div>
				{/if}
				<div>
					<label for="comments" class="mb-3 block text-sm font-semibold text-white">
						Comments <span class="font-normal text-slate-400">(Optional)</span>
					</label>
					<textarea
						name="comments"
						id="comments"
						rows="4"
						placeholder="Let the event coordinators know about your experience, preferences, or availability..."
						class="w-full rounded-lg border border-slate-600 bg-slate-700/50 px-4 py-3 text-sm text-white placeholder-slate-400 focus:border-sky-500 focus:ring-2 focus:ring-sky-500/20"
					></textarea>
				</div>
			</div>

			<div class="flex justify-end gap-3 px-6 pb-4">
				<button
					type="button"
					onclick={() => positionRequestModal?.close()}
					class="cursor-pointer rounded-lg bg-slate-600 px-4 py-2.5 text-sm font-medium text-slate-300 transition-colors hover:bg-slate-700"
				>
					Cancel
				</button>
				<button
					type="submit"
					class="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-sky-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-sky-700"
				>
					<IconPlus class="h-4 w-4" />
					Submit Request
				</button>
			</div>
		</form>
	</div>
</Modal>
