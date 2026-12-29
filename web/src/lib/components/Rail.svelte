<script lang="ts">
	import { tick } from 'svelte';

	import { color, MAX_PINS } from '$lib/app/color.svelte';
	import { chordLabel } from '$lib/app/format';
	import { prefs } from '$lib/app/prefs.svelte';
	import { ALL_LABEL, app } from '$lib/app/state.svelte';
	import {
		NAV_FOOT,
		NAV_TOP,
		navOrder,
		pinnable,
		runNav,
		type NavAction,
		type Pinned
	} from '$lib/app/surfaces/rail.svelte';
	import { targetEl } from '$lib/dom';
	import { notes } from '$lib/notes/store.svelte';

	import NavIcon from './NavIcon.svelte';
	import Twins from './Twins.svelte';

	const strip = $derived(prefs.nav === 'strip');
	const current = $derived.by(() => {
		const p = app.focused();
		return p?.type === 'query' ? p.q : null;
	});
	const toPin = $derived(pinnable(app));
	const pressed = $derived(toPin !== null && color.pinned(toPin));
	const full = $derived(toPin !== null && !color.canToggle(toPin));

	const tips = $derived<Record<NavAction, string>>({
		all: ALL_LABEL,
		search: `search · ${chordLabel({ key: 'k' })}`,
		'new note': 'new note',
		pin:
			toPin === null
				? 'pin · focus a query first'
				: full
					? `pin · at most ${MAX_PINS} pins`
					: `${pressed ? 'unpin' : 'pin'} ${toPin}`,
		report: `report a problem · ${chordLabel({ key: '.' })}`,
		help: 'help · ?',
		settings: `settings · ${chordLabel({ key: ',' })}`
	});
	const labels = $derived<Partial<Record<NavAction, string>>>({
		pin: pressed ? 'unpin query' : 'pin query',
		report: 'report a problem'
	});
	/** An open editor ends on blur, and the report must see it open. */
	const keepFocus = (e: MouseEvent) => e.preventDefault();
	const order = $derived(navOrder());
	const at = (name: NavAction) => order.indexOf(name);
	const pins = $derived(order.filter((item): item is Pinned => typeof item === 'object'));
	const sel = (i: number) => app.railFocus?.sel === i;
	const abbr = (q: string) => q.replace(/^tag:/, '').slice(0, 3);
	const named = (q: string, n: number | null) => (n === null ? q : `${q}, ${n} notes`);

	let nav = $state<HTMLElement | null>(null);
	let tip = $state<{ text: string; y: number } | null>(null);
	let tipped: HTMLElement | null = null;
	function tipFor(el: Element | null | undefined) {
		tipped = el?.closest<HTMLElement>('[data-tip]') ?? null;
		const r = tipped?.getBoundingClientRect();
		tip = tipped && r ? { text: tipped.dataset.tip ?? '', y: r.top + r.height / 2 } : null;
	}
	// a label can change under a resting pointer
	$effect(() => {
		if (!nav) return;
		const relabel = new MutationObserver(() => tipFor(tipped?.isConnected ? tipped : null));
		relabel.observe(nav, { subtree: true, childList: true, attributeFilter: ['data-tip'] });
		return () => relabel.disconnect();
	});
	$effect(() => {
		void app.railFocus?.sel;
		const rail = !strip;
		void tick().then(() => {
			const el = nav?.querySelector('.sel');
			el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			if (rail) tipFor(el);
		});
	});
</script>

{#snippet action(name: NavAction)}
	<button
		type="button"
		class="icon"
		class:sel={sel(at(name))}
		data-tour={name === 'search' || name === 'help' || name === 'settings' ? name : undefined}
		data-tip={tips[name]}
		aria-label={labels[name] ?? name}
		aria-pressed={name === 'pin' ? pressed : undefined}
		disabled={name === 'pin' && (toPin === null || full)}
		onmousedown={name === 'report' ? keepFocus : undefined}
		onclick={() => runNav(app, at(name))}
	>
		<NavIcon {name} />
	</button>
{/snippet}

{#if strip}
	<nav id="nav" class="strip" bind:this={nav}>
		<Twins />
		<button
			type="button"
			class="chip"
			class:sel={sel(at('all'))}
			aria-current={current === '' ? 'true' : undefined}
			aria-label={ALL_LABEL}
			onclick={() => runNav(app, at('all'))}
		>
			{ALL_LABEL}
		</button>
		<button
			type="button"
			class="field"
			class:sel={sel(at('search'))}
			data-tour="search"
			aria-label="search"
			onclick={() => runNav(app, at('search'))}
		>
			<NavIcon name="search" /><span class="ph">Search</span><kbd>{chordLabel({ key: 'k' })}</kbd>
		</button>
		<button
			type="button"
			class="chip add"
			class:sel={sel(at('new note'))}
			aria-label="new note"
			onclick={() => runNav(app, at('new note'))}
		>
			<NavIcon name="new note" />note
		</button>
		<button
			type="button"
			class="chip add"
			class:sel={sel(at('pin'))}
			aria-label={pressed ? 'unpin query' : 'pin query'}
			aria-pressed={pressed}
			disabled={toPin === null || full}
			title={tips.pin}
			onclick={() => runNav(app, at('pin'))}
		>
			<NavIcon name="pin" />{pressed ? 'unpin' : 'pin'}
		</button>
		<div class="pins">
			{#each pins as item (item.q)}
				{@const n = notes.count(item.q)}
				{@const i = order.indexOf(item)}
				<button
					type="button"
					class="chip"
					class:sel={sel(i)}
					aria-current={current === item.q ? 'true' : undefined}
					aria-label={named(item.q, n)}
					title={item.q}
					onclick={() => runNav(app, i)}
				>
					{item.label}
					{#if n !== null}<span class="count">{n}</span>{/if}
				</button>
			{/each}
		</div>
		<span class="spacer"></span>
		{#each NAV_FOOT as name (name)}{@render action(name)}{/each}
	</nav>
{:else}
	<nav
		id="nav"
		class="rail"
		data-tour-beside
		bind:this={nav}
		onpointerover={(e) => tipFor(targetEl(e))}
		onpointerleave={() => tipFor(nav?.querySelector('.sel'))}
		onfocusin={(e) => tipFor(targetEl(e))}
		onfocusout={() => tipFor(null)}
	>
		<Twins />
		<span class="rule"></span>
		<button
			type="button"
			class="icon"
			class:sel={sel(at('all'))}
			aria-current={current === '' ? 'true' : undefined}
			aria-label={ALL_LABEL}
			data-tip={ALL_LABEL}
			onclick={() => runNav(app, at('all'))}
		>
			<NavIcon name="all" />
		</button>
		{#each NAV_TOP as name (name)}{@render action(name)}{/each}
		<div
			class="shelf"
			class:bare={!pins.length}
			onscroll={() => tipFor(nav?.querySelector('.sel'))}
		>
			{#each pins as item (item.q)}
				{@const n = notes.count(item.q)}
				{@const i = order.indexOf(item)}
				<button
					type="button"
					class="icon"
					class:sel={sel(i)}
					aria-current={current === item.q ? 'true' : undefined}
					aria-label={named(item.q, n)}
					data-tip={n === null ? item.q : `${item.q} · ${n}`}
					onclick={() => runNav(app, i)}
				>
					<span class="abbr">{abbr(item.q)}</span>
				</button>
			{/each}
		</div>
		{#each NAV_FOOT as name (name)}{@render action(name)}{/each}
		<!-- the / bar stacks above .app, so no z-index here could clear it -->
		{#if tip && app.overlay !== 'cmdline'}
			<span class="tip" role="tooltip" style:top="{tip.y}px">{tip.text}</span>
		{/if}
	</nav>
{/if}

<style>
	nav {
		flex: none;
		box-sizing: border-box;
		display: flex;
		background: var(--ground);
		font-family: var(--mono);
	}
	/* railW and stripH in state.svelte.ts must match these boxes, borders included */
	.rail {
		width: var(--rail-w);
		flex-direction: column;
		align-items: center;
		gap: 4px;
		padding: 10px 0 calc(10px + var(--safe-bottom));
		border-right: 1px solid var(--hairline);
	}
	.strip {
		height: calc(var(--barh) - 4px);
		align-items: center;
		gap: 4px;
		padding: 0 6px 0 10px;
		border-bottom: 1px solid var(--hairline);
	}
	.pins,
	.shelf {
		display: flex;
		align-items: center;
		min-width: 0;
		min-height: 0;
		overscroll-behavior: contain;
		scrollbar-width: none;
	}
	.pins {
		flex: 0 1 auto;
		gap: 4px;
		overflow-x: auto;
	}
	.shelf {
		flex: 1;
		width: 100%;
		flex-direction: column;
		overflow-y: auto;
	}
	/* space the buttons with margins; a gap would also add space around the shades */
	.shelf > button + button {
		margin-top: 4px;
	}
	.shelf > button:last-of-type {
		margin-bottom: auto;
	}
	.shelf.bare::before,
	.shelf.bare::after {
		display: none;
	}
	.shelf::before,
	.shelf::after {
		content: '';
		position: sticky;
		z-index: 1;
		flex: none;
		align-self: stretch;
		height: 10px;
		opacity: 0.3;
		pointer-events: none;
	}
	.shelf::before {
		top: 0;
		margin-bottom: -10px;
		background: linear-gradient(var(--sheet-shadow), transparent);
	}
	.shelf::after {
		bottom: 0;
		margin-top: -10px;
		background: linear-gradient(transparent, var(--sheet-shadow));
	}
	@supports (animation-timeline: scroll()) {
		.shelf::before {
			animation: shade-in linear both;
			animation-timeline: scroll();
			animation-range: 0 40px;
		}
		.shelf::after {
			animation: shade-out linear both;
			animation-timeline: scroll();
			animation-range: calc(100% - 40px) 100%;
		}
	}
	@keyframes shade-in {
		to {
			opacity: 1;
		}
	}
	@keyframes shade-out {
		from {
			opacity: 1;
		}
	}
	.spacer {
		flex: 1;
	}
	.rule {
		flex: none;
		width: 28px;
		height: 1px;
		margin: 4px 0 6px;
		background: var(--hairline);
	}
	button {
		position: relative;
		display: flex;
		flex: none;
		align-items: center;
		justify-content: center;
		min-height: 0;
		padding: 0;
		border: 0;
		background: none;
		color: var(--muted);
		font: inherit;
		cursor: pointer;
	}
	button:hover:not(:disabled),
	button[aria-current],
	button[aria-pressed='true'] {
		color: var(--ink);
		background: color-mix(in srgb, var(--hairline) 55%, transparent);
	}
	button:disabled {
		opacity: 0.45;
		cursor: default;
	}
	button.sel {
		color: var(--ink);
		background: var(--cursorbg);
	}
	button:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	.icon {
		width: var(--barh);
		height: var(--barh);
		border-radius: var(--radius-sm);
	}
	.strip .icon {
		--icon-size: 18px;
		width: calc(var(--barh) - 8px);
		height: calc(var(--barh) - 8px);
	}
	.abbr {
		font: 500 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--ink);
	}
	/* above the folder gutter's sheets, which go up to z 799 */
	.tip {
		position: fixed;
		left: calc(var(--rail-w) - 4px);
		transform: translateY(-50%);
		z-index: 810;
		padding: 5px 9px;
		border-radius: var(--radius-sm);
		background: var(--ink);
		color: var(--ground);
		font: 400 calc(12px * var(--ui-scale)) var(--mono);
		white-space: nowrap;
		pointer-events: none;
	}
	.chip {
		height: calc(var(--barh) - 14px);
		gap: 8px;
		padding: 0 12px;
		border-radius: var(--radius-sm);
		color: var(--ink);
		font-size: calc(12.5px * var(--ui-scale));
		white-space: nowrap;
	}
	.chip .count {
		color: var(--muted);
		font-size: calc(11px * var(--ui-scale));
	}
	.chip.add {
		--icon-size: 13px;
		--icon-stroke: 2;
		gap: 6px;
		border: 1px dashed var(--hairline);
		color: var(--muted);
	}
	.field {
		--icon-size: 15px;
		height: calc(var(--barh) - 14px);
		width: min(260px, 30vw);
		gap: 8px;
		justify-content: flex-start;
		margin-inline: 6px;
		padding: 0 6px 0 10px;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--surface);
		font-size: calc(12.5px * var(--ui-scale));
	}
	.field .ph {
		flex: 1;
		text-align: left;
		font-family: var(--sans);
	}
	kbd {
		padding: 1px 5px;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
	}
</style>
