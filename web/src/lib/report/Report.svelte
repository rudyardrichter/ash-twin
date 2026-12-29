<!-- Until the form opens, nothing here takes focus, because an open editor ends
     on blur and the problem can be inside it. -->
<script lang="ts">
	import { untrack } from 'svelte';

	import { isEscChord, targetEl } from '$lib/dom';
	import { tapLight } from '$lib/haptics';

	import Btn from '$lib/components/Btn.svelte';

	import { context, type Context } from './context';
	import ReportForm, { type Chosen } from './ReportForm.svelte';
	import { REPORT_SEEN, reporting, type ShellFacts } from './reporting.svelte';
	import { labelOf, sameRect, spotOf, unitAt, wider, wordAt, wordsOf, type Point } from './spot';

	let { facts }: { facts: () => ShellFacts } = $props();

	interface Pick {
		at: 'pick';
		el: Element | null;
		inner: Element[];
		word: DOMRect | null;
	}

	type Step = { at: 'intro' } | Pick | { at: 'write'; chosen: Chosen; details: Context };

	/** From the first choice, before the form takes focus and ends the open
	    editor. */
	let details: Context | null = null;

	let step = $state.raw<Step>(localStorage.getItem(REPORT_SEEN) ? firstPick() : { at: 'intro' });
	const lit = $derived(step.at === 'pick' ? step.el : step.at === 'write' ? step.chosen.el : null);
	const word = $derived(step.at === 'pick' ? step.word : null);

	function firstPick(): Pick {
		const field = document.activeElement;
		const el = field === document.body ? null : field;
		return { at: 'pick', el, inner: [], word: null };
	}

	function begin() {
		step = firstPick();
		// Can throw when storage is full, so keep it last.
		localStorage.setItem(REPORT_SEEN, '1');
	}

	const own = (e: Event) => targetEl(e)?.closest('[data-report]') != null;

	let point: Point | null = null;

	function aim(p: Point) {
		if (step.at !== 'pick') return;
		point = p;
		const el = unitAt(p);
		// The choice stays widened while the pointer is on the same part.
		if (el && !el.closest('[data-report]') && step.inner[0] !== el)
			step = { at: 'pick', el, inner: [], word: wordAt(p) };
	}

	function resize(out: boolean) {
		if (step.at !== 'pick' || !step.el) return;
		const { el, inner } = step;
		const next = out ? wider(el) : inner.at(-1);
		if (next)
			step = { at: 'pick', el: next, inner: out ? [...inner, el] : inner.slice(0, -1), word: null };
	}

	function choose() {
		if (step.at !== 'pick' || !step.el) return;
		void tapLight();
		const { el } = step;
		const chosen = { el, spot: spotOf(el, point), label: labelOf(el), words: wordsOf(el) };
		details ??= context(facts());
		step = { at: 'write', chosen, details };
	}

	/** To cancel these would stop a scroll by touch. */
	const UNCANCELED = ['pointerdown', 'pointerup', 'touchstart'];

	export function press(e: Event) {
		if (own(e)) {
			// An open menu closes on a press outside it, which its listener on the
			// document would see.
			if (e.type !== 'click') e.stopImmediatePropagation();
			if (e.type === 'mousedown' && step.at !== 'write') e.preventDefault();
			return;
		}
		e.stopImmediatePropagation();
		if (e.cancelable && !UNCANCELED.includes(e.type)) e.preventDefault();
		if (!(e instanceof PointerEvent) || !e.isPrimary || e.button !== 0) return;
		if (e.type === 'pointerdown' || e.type === 'pointerup') aim({ x: e.clientX, y: e.clientY });
		// Wait for the click of this release, because the form makes the page inert.
		if (e.type === 'pointerup') setTimeout(choose);
	}

	export function keydown(e: KeyboardEvent) {
		if (own(e)) return;
		e.stopImmediatePropagation();
		if (isEscChord(e)) reporting.close();
		else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') resize(e.key === 'ArrowUp');
		else if (e.key === 'Enter' && !e.repeat) {
			if (step.at === 'intro') begin();
			else choose();
		} else if (e.metaKey || e.ctrlKey) return;
		e.preventDefault();
	}

	/* The chosen part can move or go, as an editor does when the form ends it. */
	let ring = $state.raw<DOMRect | null>(null);
	let chipUp = $state(false);
	const CHIP_ZONE = 160;
	$effect(() => {
		let frame = 0;
		const follow = () => {
			const now = !lit ? null : lit.isConnected ? lit.getBoundingClientRect() : ring;
			if (!sameRect(ring, now)) ring = now;
			frame = requestAnimationFrame(follow);
		};
		untrack(follow);
		return () => cancelAnimationFrame(frame);
	});

	function onpointermovecapture(e: PointerEvent) {
		aim({ x: e.clientX, y: e.clientY });
		chipUp = e.pointerType === 'mouse' && e.clientY > innerHeight - CHIP_ZONE;
	}

	function onscrollcapture() {
		if (point) aim(point);
	}

	const picking = $derived(step.at === 'pick');
	$effect(() => {
		if (!picking) return;
		document.documentElement.dataset.reporting = '';
		return () => delete document.documentElement.dataset.reporting;
	});

	/** The page outside an open modal dialog is inert. */
	function overModal(node: HTMLElement) {
		[...document.querySelectorAll('dialog:modal')].at(-1)?.append(node);
	}
</script>

<svelte:window {onpointermovecapture} {onscrollcapture} />

<div class="report" data-report {@attach overModal}>
	{#if ring && step.at !== 'intro'}
		<div
			class="spot"
			aria-hidden="true"
			style:left="{ring.left}px"
			style:top="{ring.top}px"
			style:width="{ring.width}px"
			style:height="{ring.height}px"
		>
			{#if step.at === 'pick' && lit}
				<span class="name" class:under={ring.top < 24}>{labelOf(lit)}</span>
			{/if}
		</div>
	{/if}
	{#if word}
		<div
			class="word"
			aria-hidden="true"
			style:left="{word.left}px"
			style:top="{word.top}px"
			style:width="{word.width}px"
			style:height="{word.height}px"
		></div>
	{/if}

	{#if step.at === 'intro'}
		<div class="scrim" aria-hidden="true"></div>
		<div class="card intro" role="dialog" aria-label="report a problem">
			<h3>Report a problem</h3>
			<p>
				<span class="mouse">Click</span><span class="touch">Tap</span> where the problem is and describe
				what happened. Your report goes to the admin.
			</p>
			<h4>What gets sent</h4>
			<ul>
				<li>Your username</li>
				<li>Your description of the problem</li>
				<li>Where you clicked; in a note, that's the note's ID, the line and the position in it</li>
				<li>Your browser, window size and settings</li>
				<li>Which parts of the app were open (not what's in them), and any recent errors</li>
			</ul>
			<h4>What isn't sent</h4>
			<p>
				Your notes, titles, tags and searches, unless you choose to include the text you clicked.
				You can check the whole report before you send it.
			</p>
			<div class="end">
				<Btn quiet onclick={() => reporting.close()}>Cancel</Btn>
				<Btn go onclick={begin}>Continue</Btn>
			</div>
		</div>
	{:else if step.at === 'pick'}
		<div class="card chip" class:up={chipUp} role="status">
			<span class="mouse"
				>Click where the problem is. <kbd>↑</kbd> <kbd>↓</kbd> make the outline bigger or smaller,
				<kbd>Esc</kbd> cancels.</span
			>
			<span class="touch">Tap where the problem is.</span>
			<span class="touch"><Btn quiet onclick={() => reporting.close()}>Cancel</Btn></span>
		</div>
	{:else}
		<ReportForm
			chosen={step.chosen}
			details={step.details}
			onagain={() => (step = { ...firstPick(), el: null })}
		/>
	{/if}
</div>

<style>
	:global(html[data-reporting] *) {
		cursor: crosshair !important;
	}
	.report {
		display: contents;
	}
	/* above the rail's tip and the settings sheet */
	.spot,
	.word {
		position: fixed;
		z-index: 1100;
		box-sizing: border-box;
		pointer-events: none;
	}
	.spot {
		outline: 2px solid var(--electric);
		outline-offset: 1px;
		border-radius: var(--radius-sm);
		background: color-mix(in srgb, var(--electric) 7%, transparent);
	}
	.word {
		border-radius: var(--radius-sm);
		background: color-mix(in srgb, var(--electric) 24%, transparent);
	}
	.name {
		position: absolute;
		left: -3px;
		bottom: calc(100% + 3px);
		max-width: min(320px, 90vw);
		overflow: hidden;
		padding: 1px 6px 2px;
		border-radius: var(--radius-sm);
		background: var(--electric);
		color: var(--surface);
		font: 500 calc(11px * var(--ui-scale)) / 1.4 var(--mono);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.name.under {
		top: calc(100% + 3px);
		bottom: auto;
	}
	.scrim {
		position: fixed;
		inset: 0;
		z-index: 1100;
		background: color-mix(in srgb, var(--ground) 75%, transparent);
	}
	.card {
		position: fixed;
		z-index: 1101;
		box-sizing: border-box;
		margin: 0;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		background: var(--surface);
		color: var(--ink);
		box-shadow: 0 12px 40px var(--sheet-shadow);
		font: 400 calc(13.5px * var(--ui-scale)) / 1.5 var(--sans);
	}
	.intro {
		top: 12vh;
		left: 50%;
		width: min(480px, calc(100vw - 16px));
		max-height: 84vh;
		padding: var(--space-4);
		overflow-y: auto;
		overscroll-behavior: contain;
		transform: translateX(-50%);
	}
	h3 {
		margin: 0 0 var(--space-2);
		font: 600 calc(15px * var(--ui-scale)) var(--sans);
	}
	h4 {
		margin: var(--space-3) 0 2px;
		font: 600 calc(13.5px * var(--ui-scale)) var(--sans);
	}
	p {
		margin: 0;
	}
	ul {
		margin: 0;
		padding: 0 0 0 var(--space-4);
		list-style: disc;
	}
	.end {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: var(--space-2);
		margin-top: var(--space-4);
	}
	.chip {
		/* above the format bar */
		bottom: calc(2 * var(--space-6) + var(--safe-bottom));
		left: 50%;
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-2) var(--space-3);
		white-space: nowrap;
		pointer-events: none;
		transform: translateX(-50%);
	}
	.chip.up {
		top: calc(var(--space-6) + var(--safe-top));
		bottom: auto;
	}
	.touch {
		display: none;
	}
	@media (pointer: coarse) {
		.mouse {
			display: none;
		}
		.touch {
			display: inline;
		}
		.chip {
			bottom: calc(76px + var(--safe-bottom));
			pointer-events: auto;
		}
	}
	kbd {
		padding: 0 4px;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		font: 400 0.88em var(--mono);
	}
</style>
