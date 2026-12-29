<script lang="ts">
	import { untrack } from 'svelte';

	import { dropRejection } from '$lib/app/errors';
	import { prefs, PREF_DEFAULTS } from '$lib/app/prefs.svelte';
	import { session } from '$lib/auth/session.svelte';
	import { mobileSettingsRows, SETTINGS_PAGES, type SettingsRow } from '$lib/app/settings';
	import { isEscChord, targetEl } from '$lib/dom';
	import { search } from '$lib/mobile/search.svelte';
	import { closeSettings, openSettingsPage, settingsBack, shell } from '$lib/mobile/shell.svelte';
	import { springs, uiSpring } from '$lib/motion';
	import { tapLight } from '$lib/haptics';
	import { reporting } from '$lib/report/reporting.svelte';

	import NavIcon from '$lib/components/NavIcon.svelte';
	import SettingsList from '$lib/components/SettingsList.svelte';

	const tapped =
		<A extends unknown[]>(f: (...a: A) => void) =>
		(...a: A) => {
			void tapLight();
			f(...a);
		};

	const rows = $derived(
		mobileSettingsRows().map((r): SettingsRow => ({
			...r,
			set: tapped(r.set),
			hue: r.hue && { value: r.hue.value, set: tapped(r.hue.set) }
		}))
	);

	const LOW = 0.25;
	/** px/ms */
	const FLICK = 0.5;
	const share = (v: number) => Math.round(Math.min(1, Math.max(LOW, v)) * 100) / 100;
	const stored = () => Number(prefs.settingsHPhone);

	// height as a share of the screen below the status bar
	const size = uiSpring(stored(), springs.sheet);
	// how far below its open position the sheet is, as a share of that height
	const drop = uiSpring(1, springs.sheet);
	let shown = $state(false);
	/* The panel's layout height. It trails size so a resize animates the
	   transform alone. */
	let pane = $state(stored());
	let low = $state(stored() < 1 ? stored() : 0);
	const max = $derived(size.target === 1);

	$effect(() => {
		const open = shell.settings;
		untrack(() => {
			if (open) {
				shown = true;
				// a drag that closed the sheet left it at the height it was let go at
				void size.set(stored(), { instant: true });
				pane = stored();
				drop.target = 0;
			} else if (shown) {
				void drop
					.set(1)
					.then(
						() => (shown = false),
						dropRejection('a reopen mid-slide aborts it, and the sheet stays')
					);
			}
		});
	});

	const outside = (el: Element | null) => !sheet?.contains(el);

	$effect(() => {
		const keys = shell.keys && outside(document.activeElement);
		if (shell.editing || keys || search.open) untrack(closeSettings);
	});

	// The effect doesn't re-run when the focus moves to a field of the page
	// while the keys stay up.
	function onfocusin(e: FocusEvent) {
		const to = targetEl(e);
		// A button of the page takes the focus too, and no keys come up for it.
		const field = to?.closest('input, textarea, [contenteditable]') != null;
		if (shell.settings && shell.keys && field && outside(to)) closeSettings();
	}

	const close = tapped(closeSettings);
	const back = tapped(settingsBack);
	const report = tapped(() => {
		closeSettings();
		reporting.start();
	});

	function settle(h: number) {
		if (h > pane) pane = h;
		void size.set(h).then(() => (pane = h), dropRejection('a newer height took over'));
	}

	function keep(h: number) {
		settle(h);
		prefs.set('settingsHPhone', String(h));
		if (h < 1) low = h;
	}

	function toggleMax() {
		void tapLight();
		keep(max ? low || Number(PREF_DEFAULTS.settingsHPhone) : 1);
	}

	let sheet = $state<HTMLElement | null>(null);

	function down(e: PointerEvent) {
		if (e.button !== 0 || !sheet || targetEl(e)?.closest('button')) return;
		e.preventDefault();
		// the sheet is always the whole room tall; the transform shows its top part
		const room = sheet.offsetHeight;
		const y0 = e.clientY;
		const h0 = size.current;
		let lastY = y0;
		let lastT = e.timeStamp;
		let v = 0;
		let moved = false;
		const move = (ev: PointerEvent) => {
			if (Math.abs(ev.clientY - y0) > 4) moved = true;
			if (!moved) return;
			const dt = ev.timeStamp - lastT;
			if (dt > 0) v = (ev.clientY - lastY) / dt;
			lastY = ev.clientY;
			lastT = ev.timeStamp;
			void size.set(Math.min(1, Math.max(0, h0 - (ev.clientY - y0) / room)), { instant: true });
		};
		const end = (ev: PointerEvent) => {
			removeEventListener('pointermove', move);
			removeEventListener('pointerup', end);
			removeEventListener('pointercancel', end);
			const h = size.current;
			// a finger that paused before lifting isn't a flick
			if (ev.timeStamp - lastT > 80) v = 0;
			if (ev.type === 'pointercancel') settle(h0);
			else if (!moved) toggleMax();
			else if (v > FLICK || (v >= -FLICK && h < LOW)) close();
			else keep(v < -FLICK || h > 0.95 ? 1 : share(h));
		};
		// on window, since the sheet can close and unmount mid-drag
		addEventListener('pointermove', move);
		addEventListener('pointerup', end);
		addEventListener('pointercancel', end);
	}

	function gripKey(e: KeyboardEvent) {
		const h = size.target;
		const step = { ArrowUp: h + 0.1, ArrowDown: h - 0.1, Home: LOW, End: 1 }[e.key];
		if (e.key === 'Enter' || e.key === ' ') toggleMax();
		else if (step !== undefined) keep(share(step));
		else return;
		e.preventDefault();
	}

	// A sheet or popup over this one, and a text field in this one, handle their
	// own Escape. In capture phase this runs before their listeners and before the
	// sign-in dialog's stopPropagation, hence the checks.
	function onkeydowncapture(e: KeyboardEvent) {
		if (!shell.settings || session.required || !isEscChord(e)) return;
		const over = document.querySelector('section.sheet:not([inert]), dialog:modal') !== null;
		const field = targetEl(e)?.matches('#settings-sheet input[type="text"]') === true;
		if (!over && !field) back();
	}
</script>

<svelte:window {onkeydowncapture} />
<svelte:document {onfocusin} />

{#if shown}
	<div
		id="settings-sheet"
		data-private
		role={shell.settings ? 'dialog' : undefined}
		aria-label={shell.settings ? 'settings' : undefined}
		inert={!shell.settings}
		bind:this={sheet}
		class:max
		class:closing={!shell.settings}
		style:--h={size.current}
		style:--pane={pane}
		style:--drop={drop.current}
	>
		<div class="pane">
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<header onpointerdown={down}>
				<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
				<span
					class="grip"
					role="separator"
					aria-orientation="horizontal"
					aria-label="settings height"
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={Math.round(size.target * 100)}
					tabindex="0"
					onkeydown={gripKey}
				></span>
				<div class="bar">
					{#if shell.settingsPage}
						<button type="button" class="icon" aria-label="back to settings" onclick={back}>
							<svg viewBox="0 0 44 44" aria-hidden="true">
								<polyline points="25,15 18,22 25,29" />
							</svg>
						</button>
					{/if}
					<h2>{shell.settingsPage ? SETTINGS_PAGES[shell.settingsPage].label : 'Settings'}</h2>
					<button
						type="button"
						class="icon"
						aria-label={max ? 'restore settings' : 'maximize settings'}
						onclick={toggleMax}
					>
						<svg viewBox="0 0 44 44" aria-hidden="true">
							<polyline points={max ? '15,19 22,26 29,19' : '15,25 22,18 29,25'} />
						</svg>
					</button>
					<button type="button" class="icon" aria-label="close settings" onclick={close}>
						<svg viewBox="0 0 44 44" aria-hidden="true">
							<line x1="15" y1="15" x2="29" y2="29" />
							<line x1="29" y1="15" x2="15" y2="29" />
						</svg>
					</button>
				</div>
			</header>
			<div class="body">
				<SettingsList
					{rows}
					icons
					page={shell.settingsPage}
					onpage={tapped(openSettingsPage)}
					onpress={() => void tapLight()}
				/>
				{#if !shell.settingsPage}
					<button type="button" class="report" onclick={report}>
						<NavIcon name="report" />Report a problem
					</button>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	/* Under the note's BottomSheets. While the keys are up, mobile/keyboard.ts
	   makes the shell the containing block above the keys, so size in percent. */
	#settings-sheet {
		position: fixed;
		inset-inline: 0;
		bottom: 0;
		z-index: calc(var(--z-overlay) - 1);
		height: calc(min(100dvh, 100%) - var(--safe-top));
		background: var(--surface);
		border-top: 1px solid var(--hairline);
		border-radius: var(--radius-lg) var(--radius-lg) 0 0;
		box-shadow: 0 -10px 24px -12px var(--sheet-shadow);
		transform: translateY(calc(100% * (1 - var(--h) * (1 - var(--drop)))));
		will-change: transform;
	}
	#settings-sheet.max {
		border-top-color: transparent;
		border-radius: 0;
	}
	#settings-sheet.closing {
		pointer-events: none;
	}
	.pane {
		height: calc(100% * var(--pane));
		min-height: calc(var(--tap-target) + 14px);
		display: flex;
		flex-direction: column;
	}
	header {
		flex: none;
		display: flex;
		flex-direction: column;
		padding: 0 var(--space-2) 0 var(--space-4);
		border-bottom: 1px solid var(--hairline);
		touch-action: none;
		user-select: none;
		-webkit-user-select: none;
		cursor: ns-resize;
	}
	.grip {
		align-self: center;
		width: 44px;
		height: 5px;
		margin-top: 8px;
		border-radius: var(--radius-full);
		background: var(--hairline);
	}
	.grip:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: 3px;
	}
	.bar {
		display: flex;
		align-items: center;
		gap: var(--space-1);
		min-height: var(--tap-target);
	}
	.bar:has(h2:not(:first-child)) {
		margin-left: calc(-1 * var(--space-3));
	}
	h2 {
		flex: 1;
		margin: 0;
		font: 500 calc(1.25rem * var(--ui-scale)) var(--serif-h);
		color: var(--ink);
	}
	.report {
		--icon-size: calc(20px * var(--ui-scale));
		display: flex;
		align-items: center;
		gap: var(--space-3);
		width: 100%;
		min-height: var(--tap-target);
		padding: 0 var(--space-4);
		border: 0;
		border-top: 1px solid var(--hairline);
		background: none;
		color: var(--ink);
		font: 500 calc(14px * var(--ui-scale)) / 1.3 var(--sans);
		text-align: left;
		cursor: pointer;
	}
	.report :global(svg) {
		color: var(--muted);
	}
	.report:active {
		background: var(--cursorbg);
	}
	.report:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	.icon {
		flex: none;
		width: var(--tap-target);
		height: var(--tap-target);
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}
	.icon:active {
		background: var(--cursorbg);
	}
	.icon:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	.icon svg {
		display: block;
		width: 100%;
		height: 100%;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.5;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.body {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding-bottom: calc(var(--space-4) + var(--safe-bottom));
	}
</style>
