<script lang="ts">
	import { prefs } from '$lib/app/prefs.svelte';
	import { SETTINGS_PAGES } from '$lib/app/settings';
	import { app, railW, stripH } from '$lib/app/state.svelte';
	import { isEscChord, targetEl, type WithTarget } from '$lib/dom';

	import SettingsList from './SettingsList.svelte';

	function onsel(ri: number) {
		app.settingsSel = ri;
	}

	function onstops(from: number, count: number) {
		app.settingsStops = { from, count };
		app.settingsSelTo(app.settingsSel);
	}

	function close() {
		app.overlay = null;
	}

	// keys.ts leaves a key aimed at an input alone, so the hue slider's Esc ends here.
	function keydown(e: KeyboardEvent) {
		if (isEscChord(e) && targetEl(e)?.matches('input')) app.settingsBack();
	}

	// base.css marks what this row changes on the page behind
	$effect(() => {
		if (app.overlay !== 'settings') return;
		const root = document.documentElement;
		const stop = app.settingsPageStops[app.settingsSel];
		root.dataset.settingsMark = typeof stop === 'object' ? stop.key : '';
		return () => delete root.dataset.settingsMark;
	});

	/* Height is a share of the room above the sheet's foot; width is px, or
	   null to follow Interface size. */
	let dragH = $state<number | null>(null);
	let dragW = $state<number | null>(null);
	const h = $derived(dragH ?? Number(prefs.settingsH));
	const w = $derived(dragW ?? (prefs.settingsW ? Number(prefs.settingsW) : null));

	const strip = $derived(prefs.nav === 'strip');
	const left = $derived((strip ? 0 : railW()) + 8);
	const MIN_W = 320;
	const share = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;
	const widest = () => innerWidth - left - 8;
	const fitW = (v: number) => Math.round(Math.min(widest(), Math.max(MIN_W, v)));

	let sheet = $state<HTMLElement | null>(null);

	function resizeDown(e: WithTarget<PointerEvent, HTMLSpanElement>, x: boolean, y: boolean) {
		if (e.button !== 0 || !sheet) return;
		e.preventDefault();
		e.currentTarget.setPointerCapture(e.pointerId);
		const room = app.stackH - 16;
		const x0 = e.clientX;
		const y0 = e.clientY;
		const h0 = h;
		const w0 = sheet.offsetWidth;
		const move = (ev: PointerEvent) => {
			if (y) dragH = share(h0 - (ev.clientY - y0) / room);
			if (x) dragW = fitW(w0 + ev.clientX - x0);
		};
		const end = (ev: PointerEvent) => {
			removeEventListener('pointermove', move);
			removeEventListener('pointerup', end);
			removeEventListener('pointercancel', end);
			if (ev.type !== 'pointercancel') {
				if (dragH !== null) prefs.set('settingsH', String(dragH));
				if (dragW !== null) prefs.set('settingsW', String(dragW));
			}
			dragH = null;
			dragW = null;
		};
		// On window, because Esc can unmount the sheet mid-drag and the drag must still clear
		addEventListener('pointermove', move);
		addEventListener('pointerup', end);
		addEventListener('pointercancel', end);
	}

	/* A side's keys stop here, or keys.ts would also walk the rows with them. */
	function heightKey(e: KeyboardEvent) {
		const step = { ArrowUp: h + 0.1, ArrowDown: h - 0.1, Home: 0, End: 1 }[e.key];
		if (step === undefined) return;
		prefs.set('settingsH', String(share(step)));
		e.preventDefault();
		e.stopPropagation();
	}
	function widthKey(e: KeyboardEvent) {
		const now = w ?? sheet?.offsetWidth ?? MIN_W;
		const step = { ArrowRight: now + 40, ArrowLeft: now - 40, Home: MIN_W, End: widest() }[e.key];
		if (step === undefined) return;
		prefs.set('settingsW', String(fitW(step)));
		e.preventDefault();
		e.stopPropagation();
	}

	/* keys.ts closes the sheet on Enter and cancels Space, so the button would
	   get neither as a click. */
	function ownKeys(e: KeyboardEvent) {
		if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
	}
</script>

{#if app.overlay === 'settings'}
	<!-- A sibling, not the sheet's parent, so a drag out of the sheet never
	     closes it. -->
	<div class="scrim" onclick={close} aria-hidden="true"></div>
	<div
		id="settings"
		data-private
		role="dialog"
		aria-label="settings"
		tabindex="-1"
		onkeydown={keydown}
		bind:this={sheet}
		style:--left="{left}px"
		style:--above="{strip ? stripH() : 0}px"
		style:--h={h}
		style:--w={w === null ? null : `${w}px`}
	>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<!-- a focusable separator is a widget that takes the arrow keys, Home and End -->
		<span
			class="resize top"
			role="separator"
			aria-orientation="horizontal"
			aria-label="settings height"
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={Math.round(h * 100)}
			tabindex="0"
			onpointerdown={(e) => resizeDown(e, false, true)}
			onkeydown={heightKey}
		></span>
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<span
			class="resize side"
			role="separator"
			aria-orientation="vertical"
			aria-label="settings width"
			aria-valuenow={w ?? undefined}
			tabindex="0"
			onpointerdown={(e) => resizeDown(e, true, false)}
			onkeydown={widthKey}
		></span>
		<span class="resize corner" aria-hidden="true" onpointerdown={(e) => resizeDown(e, true, true)}
		></span>
		<header>
			{#if app.settingsPage}
				<button
					type="button"
					class="icon"
					aria-label="back to settings"
					onclick={() => app.settingsTo(null)}
					onkeydown={ownKeys}
				>
					<svg viewBox="0 0 44 44" aria-hidden="true">
						<polyline points="25,15 18,22 25,29" />
					</svg>
				</button>
			{/if}
			<h2>{app.settingsPage ? SETTINGS_PAGES[app.settingsPage].label : 'Settings'}</h2>
			<button
				type="button"
				class="icon"
				aria-label="close settings"
				onclick={close}
				onkeydown={ownKeys}
			>
				<svg viewBox="0 0 44 44" aria-hidden="true">
					<line x1="15" y1="15" x2="29" y2="29" />
					<line x1="29" y1="15" x2="15" y2="29" />
				</svg>
			</button>
		</header>
		<div class="body">
			<SettingsList
				rows={app.settingsRows}
				page={app.settingsPage}
				onpage={(to) => app.settingsTo(to)}
				sel={app.settingsSel}
				{onsel}
				{onstops}
			/>
		</div>
	</div>
{/if}

<style>
	.scrim {
		position: fixed;
		inset: 0;
		z-index: 650;
	}
	#settings {
		--swatch: calc(26px * var(--box-scale));
		position: fixed;
		left: var(--left);
		bottom: calc(8px + var(--safe-bottom));
		z-index: 650;
		width: min(var(--w, calc(560px * var(--ui-scale))), calc(100vw - var(--left) - 8px));
		min-width: min(320px, calc(100vw - var(--left) - 8px));
		height: calc((100dvh - 16px - var(--safe-bottom) - var(--above)) * var(--h));
		min-height: calc(var(--tap-target) + 18px);
		display: flex;
		flex-direction: column;
		overflow: hidden;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 12px 40px var(--sheet-shadow);
		transform-origin: bottom left;
		animation: rise var(--duration-base) var(--ease-out);
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: scale(0.94);
		}
	}
	#settings:focus {
		outline: none;
	}
	header {
		flex: none;
		display: flex;
		align-items: center;
		min-height: var(--tap-target);
		padding: var(--space-1) var(--space-2) var(--space-1) var(--space-4);
		border-bottom: 1px solid var(--hairline);
	}
	header:has(h2:not(:first-child)) {
		padding-left: var(--space-2);
	}
	.resize {
		position: absolute;
		z-index: 2;
		touch-action: none;
	}
	.resize.top {
		top: 0;
		left: 0;
		right: 14px;
		height: 6px;
		cursor: ns-resize;
	}
	.resize.side {
		top: 14px;
		right: 0;
		bottom: 0;
		width: 6px;
		cursor: ew-resize;
	}
	.resize.corner {
		top: 0;
		right: 0;
		width: 14px;
		height: 14px;
		cursor: nesw-resize;
	}
	.resize:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	h2 {
		flex: 1;
		margin: 0;
		font: 500 calc(1.25rem * var(--ui-scale)) var(--serif-h);
		color: var(--ink);
	}
	.icon {
		width: calc(36px * var(--box-scale));
		height: calc(36px * var(--box-scale));
		min-height: 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		cursor: pointer;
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
	.icon:hover {
		color: var(--ink);
		background: var(--cursorbg);
	}
	.icon:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	.body {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding-bottom: var(--space-3);
	}
</style>
