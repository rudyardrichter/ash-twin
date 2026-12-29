<!-- Shared by the desktop and phone sheets. -->
<script module lang="ts">
	// at module scope because the list unmounts on close, and a resting mouse
	// must not read as a move after a reopen
	let pointerAt = '';
</script>

<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	import { dropRejection } from '$lib/app/errors';
	import {
		pageStops,
		SETTINGS_PAGES,
		type SettingsGroup,
		type SettingsPage,
		type SettingsRow,
		type SettingsStop
	} from '$lib/app/settings';
	import { remembered } from '$lib/auth/remembered';
	import { ENCRYPTION, keys } from '$lib/keys/state.svelte';
	import { targetEl, type WithTarget } from '$lib/dom';

	import Btn from './Btn.svelte';
	import ColorPicker from './ColorPicker.svelte';
	import Popup from './Popup.svelte';
	import SettingsGroove from './SettingsGroove.svelte';
	import SettingsIcon from './SettingsIcon.svelte';

	let {
		rows,
		page = null,
		icons = false,
		onpage,
		sel = -1,
		onsel,
		onstops,
		onpress
	}: {
		rows: SettingsRow[];
		page?: SettingsPage | null;
		icons?: boolean;
		onpage?: (to: SettingsPage) => void;
		sel?: number;
		onsel?: (ri: number) => void;
		onstops?: (from: number, count: number) => void;
		onpress?: () => void;
	} = $props();

	interface Group {
		name?: SettingsGroup;
		stops: { stop: SettingsStop; ri: number }[];
	}

	const keyOf = (stop: SettingsStop) => (typeof stop === 'string' ? stop : stop.key);
	const shown = $derived(pageStops(rows, page));
	const groups = $derived.by(() => {
		const out: Group[] = [];
		shown.forEach((stop, ri) => {
			const name = typeof stop === 'string' ? undefined : stop.group;
			const last = out.at(-1);
			if (last && last.name === name) last.stops.push({ stop, ri });
			else out.push({ name, stops: [{ stop, ri }] });
		});
		return out;
	});
	const handle = remembered()?.handle ?? '';

	type AccountModule = typeof import('$lib/auth/account.svelte');
	type Parts = typeof import('./settings');
	let acct = $state.raw<AccountModule | null>(null);
	let parts = $state.raw<Parts | null>(null);
	const user = $derived(acct?.account.user ?? acct?.account.known ?? null);
	const leaving = $derived(acct?.account.leaving ?? 'idle');

	onMount(() => {
		void import('$lib/auth/account.svelte').then((m) => {
			m.account.load();
			acct = m;
		}, dropRejection('account line; the next open retries'));
	});

	/* Without `listed`, the list that loads second would move the stops under
	   the cursor. */
	let listed = $state(false);

	$effect(() => {
		if (!acct || !user) return;
		void acct.loadLists().then(() => (listed = true));
		void import('./settings').then(
			(m) => (parts = m),
			dropRejection('account lists; the next open retries')
		);
	});

	/* A read of the keys that failed counts as an answer, so j and k still reach the rows. */
	const encrypts = $derived(ENCRYPTION && keys.offered);
	const keyList = $derived(encrypts && keys.on && keys.list.read === 'answered' ? keys.list : null);
	const keysRead = $derived(!encrypts || keys.list.read !== 'waiting');
	const passkeyStops = $derived(
		acct && parts ? parts.passkeyStops(acct.passkeys.rows, keyList) : 0
	);
	const deviceStops = $derived(acct && parts ? parts.deviceStops(acct.sessions.rows, keyList) : 0);
	const appStops = $derived(acct && parts ? parts.appStops(acct.apps.rows) : 0);
	const stops = $derived(
		page === 'account' && listed && keysRead ? passkeyStops + deviceStops + appStops : 0
	);

	$effect(() => {
		const from = shown.length;
		const count = stops;
		untrack(() => onstops?.(from, count));
	});
	onDestroy(() => onstops?.(shown.length, 0));

	let outButton = $state.raw<HTMLElement | null>(null);

	function signOut(e: WithTarget<MouseEvent, HTMLButtonElement>) {
		outButton = e.currentTarget;
		void acct?.signOut().catch((err: unknown) => acct?.signOutFailed(err));
	}

	function signOutConfirmed() {
		void acct?.signOut(true).catch((err: unknown) => acct?.signOutFailed(err));
	}

	function signOutAnyway() {
		void acct?.signOutAnyway().catch((err: unknown) => acct?.signOutFailed(err));
	}

	let armed = $state<string | null>(null);
	let disarming = 0;

	function disarm() {
		clearTimeout(disarming);
		armed = null;
	}
	onDestroy(disarm);

	/* A row added or removed puts another stop under the same `sel`. Watch
	   `sel`, not the focus, because Safari doesn't focus a clicked button. */
	$effect(() => {
		void sel;
		void passkeyStops;
		void deviceStops;
		void appStops;
		disarm();
	});

	function twice(id: string): boolean {
		const second = armed === id;
		disarm();
		if (!second) {
			armed = id;
			disarming = window.setTimeout(disarm, 4000);
		}
		return second;
	}

	function pressed(e: MouseEvent) {
		if (targetEl(e)?.closest('button')) onpress?.();
	}

	let list = $state<HTMLElement | null>(null);

	/* The phone has no cursor, so `sel` is -1 there. */
	let was = untrack(() => page);
	$effect(() => {
		const turned = page !== was;
		was = page;
		if (sel >= 0) list?.querySelector('.row.sel')?.scrollIntoView({ block: 'nearest' });
		else if (turned)
			(page ? list?.firstElementChild : list?.querySelector('.link'))?.scrollIntoView({
				block: 'nearest'
			});
	});

	const reachable = (ri: number) => ri < shown.length + stops;

	/* A row j scrolled under a resting mouse reports a pointer event too; only a
	   pointer that moved may take the selection from the keyboard. */
	function hover(e: PointerEvent, ri: number) {
		if (!onsel) return;
		const at = `${e.screenX},${e.screenY}`;
		if (at === pointerAt) return;
		pointerAt = at;
		if (reachable(ri)) onsel(ri);
	}

	function stopAt(ri: number, kind?: 'link'): HTMLAttributes<HTMLElement> {
		return {
			class: ['row', kind, { sel: ri === sel }],
			onpointermove: (e) => hover(e, ri),
			onfocusin: () => reachable(ri) && onsel?.(ri),
			onfocusout: (e: WithTarget<FocusEvent, HTMLElement>) => {
				const to = e.relatedTarget;
				if (!(to instanceof Node && e.currentTarget.contains(to))) disarm();
			}
		};
	}

	/* keys.ts closes the sheet on Enter and cancels Space, so a focused button
	   would get neither as a click. A held Enter repeats the click, and would both
	   arm and confirm a button that takes two presses. */
	function ownKeys(e: KeyboardEvent) {
		if ((e.key !== 'Enter' && e.key !== ' ') || !targetEl(e)?.closest('button')) return;
		e.stopPropagation();
		if (e.repeat) e.preventDefault();
	}
</script>

<div class="list" bind:this={list}>
	{#each groups as group (keyOf(group.stops[0]!.stop))}
		<section class="group">
			{#if group.name}
				<h3>{group.name}</h3>
			{/if}
			{#each group.stops as { stop, ri } (keyOf(stop))}
				{#if typeof stop === 'string'}
					<button type="button" {...stopAt(ri, 'link')} onclick={() => onpage?.(stop)}>
						{#if icons}<SettingsIcon name={stop} />{/if}
						<span class="label">
							<span class="name">{SETTINGS_PAGES[stop].label}</span>
							<span class="hint">{SETTINGS_PAGES[stop].hint}</span>
						</span>
						<svg class="chevron" viewBox="0 0 44 44" aria-hidden="true">
							<polyline points="19,15 26,22 19,29" />
						</svg>
					</button>
				{:else}
					<div {...stopAt(ri)}>
						<div class="head">
							{#if icons}<SettingsIcon name={stop.key} />{/if}
							<div class="label">
								<span class="name">{stop.label}</span>
								<span class="hint">{stop.hint}</span>
							</div>
						</div>
						{#if stop.hue}
							<ColorPicker
								hue={stop.hue.value}
								onpick={stop.hue.set}
								{handle}
								title={user?.display_name ?? `@${handle}`}
							/>
						{:else}
							<SettingsGroove row={stop} />
						{/if}
					</div>
				{/if}
			{/each}
		</section>
	{/each}
	{#if page === 'account' && acct && user}
		<div class="account" class:icons onkeydown={ownKeys} onclick={pressed} role="presentation">
			<div class="who">
				<div class="head">
					{#if icons}<SettingsIcon name="account" />{/if}
					<div class="label">
						<span class="name">Signed in as {user.display_name ?? user.handle}</span>
						<span class="hint handle">@{user.handle}</span>
					</div>
				</div>
				<Btn disabled={leaving !== 'idle'} onclick={signOut}>
					{leaving === 'saving' ? 'Saving…' : 'Sign out'}
				</Btn>
				{#if leaving === 'ask' && outButton}
					<Popup
						title="Sign out?"
						width="340px"
						opener={outButton}
						buttons={[
							{ label: 'Cancel' },
							{ label: 'Sign out', go: true, press: signOutConfirmed }
						]}
						onclose={acct.cancelSignOut}
					>
						After you sign out, you'll need your recovery code to open your private notes.
					</Popup>
				{/if}
				{#if acct.account.failed}
					<p class="alert" role="alert">{acct.account.failed}</p>
				{/if}
				{#if leaving === 'warn'}
					<p class="alert" role="alert">{acct.UNSENT}</p>
					<span class="choices">
						<Btn onclick={signOutAnyway}>Sign out anyway</Btn>
						<Btn onclick={acct.cancelSignOut}>Cancel</Btn>
					</span>
				{/if}
			</div>
			{#if parts}
				<parts.Passkeys stop={(i) => stopAt(shown.length + i)} {armed} {twice} />
				<parts.Devices stop={(i) => stopAt(shown.length + passkeyStops + i)} {armed} {twice} />
				<parts.Apps
					stop={(i) => stopAt(shown.length + passkeyStops + deviceStops + i)}
					{armed}
					{twice}
				/>
				{#if encrypts}
					<parts.PrivateNotes />
				{/if}
			{/if}
		</div>
	{/if}
</div>

<style>
	.group + .group,
	.group + .account {
		border-top: 1px solid var(--hairline);
	}
	.group h3,
	.account :global(.part > h3) {
		margin: 0;
		padding: var(--space-4) var(--space-4) var(--space-1);
		font: 500 calc(10.5px * var(--ui-scale)) var(--mono);
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.group:not(:has(h3)) {
		padding-top: var(--space-2);
	}
	.group :global(.row) {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: var(--space-2) var(--space-4);
	}
	.list :global(.row.sel) {
		background: var(--cursorbg);
	}
	.group .link {
		flex-direction: row;
		align-items: center;
		gap: var(--space-3);
		width: 100%;
		min-height: var(--tap-target);
		border: 0;
		background: none;
		color: inherit;
		font: inherit;
		text-align: left;
		cursor: pointer;
	}
	.chevron {
		flex: none;
		margin-left: auto;
		width: calc(28px * var(--box-scale));
		height: calc(28px * var(--box-scale));
		fill: none;
		stroke: var(--muted);
		stroke-width: 1.5;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.link:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	.head {
		display: flex;
		gap: var(--space-3);
		min-width: 0;
	}
	.label {
		display: flex;
		flex-direction: column;
		gap: 1px;
		min-width: 0;
	}
	.name {
		font: 500 calc(14px * var(--ui-scale)) / 1.3 var(--sans);
		color: var(--ink);
	}
	.hint {
		font-size: calc(12.5px * var(--ui-scale));
		line-height: 1.35;
		color: var(--muted);
	}
	.handle {
		font-family: var(--mono);
	}
	.account {
		--icon-col: calc(14px * var(--ui-scale));
		--icon-gap: var(--space-2);
	}
	/* Must match the size of SettingsIcon and the gap of .head. */
	.account.icons {
		--icon-col: calc(20px * var(--ui-scale));
		--icon-gap: var(--space-3);
	}
	.who {
		display: grid;
		grid-template-columns: minmax(0, 1fr) max-content;
		align-items: center;
		gap: var(--space-2) var(--space-3);
		padding: var(--space-4) var(--space-4) var(--space-3);
	}
	.alert {
		grid-column: 1 / -1;
		margin: 0;
		font-size: calc(13px * var(--ui-scale));
		color: var(--muted);
	}
	.choices {
		grid-column: 1 / -1;
		display: flex;
		gap: var(--space-2);
	}
</style>
