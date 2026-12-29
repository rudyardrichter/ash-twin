<script lang="ts">
	import { untrack } from 'svelte';

	import { color } from '$lib/app/color.svelte';
	import {
		askedWords,
		cut,
		firstTopic,
		search,
		topicsFor,
		type Hit,
		type Part
	} from '$lib/app/help';
	import { prefs } from '$lib/app/prefs.svelte';
	import { app } from '$lib/app/state.svelte';
	import { tour } from '$lib/app/tour.svelte';
	import { remembered } from '$lib/auth/remembered';
	import { isEscChord, isMac, isPaletteChord, type WithTarget } from '$lib/dom';

	import NavIcon from './NavIcon.svelte';
	import { glyph } from './ReadersMark.svelte';

	const open = $derived(app.overlay === 'help');
	const vim = $derived(prefs.vim === 'on');
	const topics = $derived(topicsFor({ vim, strip: prefs.nav === 'strip', mac: isMac() }));

	let topic = $state('');
	let q = $state('');
	let filter = $state<HTMLInputElement>();
	let list = $state<HTMLElement>();

	// Before the card renders, so its first frame already shows the topic.
	$effect.pre(() => {
		if (!open) return;
		untrack(() => {
			topic = firstTopic(vim, app.mode !== 'reader', app.focused()?.type);
			q = '';
		});
	});

	const shown = $derived(topics.find((t) => t.name === topic) ?? topics[0]!);
	const asked = $derived(askedWords(q));
	const rows = $derived(
		asked.length ? search(topics, asked) : shown.rows.map((row): Hit => ({ topic: shown, row }))
	);
	const NONE = 'No help matches that. Try one word, such as "delete" or "share".';
	const status = $derived(
		!asked.length
			? ''
			: rows.length
				? `${rows.length} ${rows.length === 1 ? 'result' : 'results'}`
				: NONE
	);

	function close() {
		app.overlay = null;
	}

	function init(node: HTMLInputElement) {
		node.focus();
	}

	function go(name: string) {
		topic = name;
		q = '';
		filter?.focus();
	}

	/** In heights of the list. */
	const SCROLL: Record<string, number> = {
		ArrowDown: 0.2,
		ArrowUp: -0.2,
		PageDown: 0.9,
		PageUp: -0.9
	};

	// keys.ts reads a bare letter as a command, so no key typed in the card reaches it.
	function keydown(e: WithTarget<KeyboardEvent, HTMLDivElement>) {
		e.stopPropagation();
		if (isPaletteChord(e)) {
			e.preventDefault();
			app.grammar.clear();
			app.overlay = 'palette';
		} else if (isEscChord(e)) {
			e.preventDefault();
			if (q) q = '';
			else close();
		} else if (e.key === '?' && !q.trim()) {
			e.preventDefault();
			close();
		} else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !q.trim()) {
			e.preventDefault();
			const n = topics.length;
			const i = (topics.indexOf(shown) + (e.key === 'ArrowLeft' ? n - 1 : 1)) % n;
			go(topics[i]!.name);
		} else if (list && e.key in SCROLL) {
			e.preventDefault();
			list.scrollTop += SCROLL[e.key]! * list.clientHeight;
		} else if (e.key === 'Tab') {
			// Focus that leaves the card goes behind the scrim, where keys.ts takes every key.
			e.preventDefault();
			const stops = [...e.currentTarget.querySelectorAll<HTMLElement>('input, button')];
			const n = stops.length;
			const i = stops.findIndex((el) => el === document.activeElement);
			const j = i < 0 ? (e.shiftKey ? n - 1 : 0) : (i + (e.shiftKey ? n - 1 : 1)) % n;
			stops[j]?.focus();
		}
	}

	// On the press and not the click, so a drag out of the field doesn't close the card.
	function press(e: MouseEvent) {
		if (e.target !== filter) e.preventDefault();
		if (e.button === 0 && e.target === e.currentTarget) close();
	}
</script>

{#snippet marked(s: string)}
	{#each cut(s, asked) as piece, i (i)}{#if i % 2}<mark>{piece}</mark>{:else}{piece}{/if}{/each}
{/snippet}

{#snippet part(p: Part)}
	{#if typeof p === 'string'}{@render marked(p)}{:else if 'key' in p}<kbd
			>{@render marked(p.key)}</kbd
		>{:else}<span class="pic"
			>{#if 'icon' in p}<NavIcon name={p.icon} />{:else}{@render glyph(p.lock)}{/if}</span
		>{/if}
{/snippet}

{#snippet line({ topic, row: [what, how] }: Hit)}
	<div class="row">
		<b class:keys={topic.keys}>{@render marked(what)}</b>
		<span
			>{#each [how].flat() as p, i (i)}{@render part(p)}{/each}{#if asked.length}<span class="where"
					>{topic.name}</span
				>{/if}</span
		>
	</div>
{/snippet}

{#if open}
	<div id="help" role="presentation" onmousedown={press}>
		<div
			class="card"
			role="dialog"
			aria-modal="true"
			aria-label="help"
			tabindex="-1"
			onkeydown={keydown}
		>
			<div class="q">
				<label>
					<NavIcon name="search" />
					<span class="sr">search the help</span>
					<input
						use:init
						bind:this={filter}
						bind:value={q}
						placeholder="what do you want to do?"
						spellcheck="false"
						autocomplete="off"
					/>
				</label>
				<button type="button" class="close" aria-label="close help" onclick={close}>
					<svg viewBox="0 0 44 44" aria-hidden="true">
						<line x1="15" y1="15" x2="29" y2="29" />
						<line x1="29" y1="15" x2="15" y2="29" />
					</svg>
				</button>
			</div>
			<div class="topics" class:dim={asked.length > 0} role="group" aria-label="topics">
				{#each topics as t (t.name)}
					<button
						type="button"
						aria-pressed={!asked.length && t === shown}
						onclick={() => go(t.name)}>{t.name}</button
					>
				{/each}
			</div>
			<!-- a new list starts at its top -->
			{#key asked.length ? q : shown}
				<div class="rows" bind:this={list}>
					{#each rows as h, i (i)}{@render line(h)}{:else}
						<p class="none">{NONE}</p>
					{/each}
				</div>
			{/key}
			<p class="sr" role="status">{status}</p>
			<div class="foot">
				<span>← → change the topic · Esc closes</span>
				{#if color.hue !== null && remembered()}
					<button
						type="button"
						class="replay"
						onclick={() => {
							close();
							tour.replay();
						}}>Replay tour</button
					>
				{/if}
			</div>
		</div>
	</div>
{/if}

<style>
	#help {
		position: fixed;
		inset: 0;
		display: flex;
		z-index: 630;
		background: color-mix(in srgb, var(--ground) 75%, transparent);
		/* top-anchored, so a topic with fewer rows never moves the tabs */
		align-items: flex-start;
		justify-content: center;
		padding-top: 12vh;
	}
	.card {
		width: min(680px, 94vw);
		max-height: 84vh;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 12px 40px var(--sheet-shadow);
		overflow: hidden;
		outline: 0;
		font: 400 calc(13px * var(--ui-scale)) / 1.3 var(--sans);
	}
	.q {
		display: flex;
		align-items: center;
		padding: 0 4px 0 14px;
		border-bottom: 1px solid var(--hairline);
	}
	.q label {
		--icon-size: 15px;
		flex: 1;
		display: flex;
		align-items: center;
		gap: var(--space-2);
		min-width: 0;
		color: var(--muted);
	}
	.q input {
		flex: 1;
		min-width: 0;
		padding: 12px 0;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--ink);
		font: 400 calc(14px * var(--ui-scale)) var(--sans);
	}
	.q input::placeholder {
		color: var(--muted);
	}
	.close {
		flex: none;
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
	.close:hover {
		color: var(--ink);
		background: var(--cursorbg);
	}
	.close svg {
		display: block;
		width: 100%;
		height: 100%;
		stroke: currentColor;
		stroke-width: 1.5;
		stroke-linecap: round;
	}
	kbd {
		padding: 0 4px;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		font: 400 0.88em var(--mono);
		white-space: nowrap;
	}
	.pic {
		--icon-size: 1.25em;
		--glyph-size: 1.15em;
		display: inline-flex;
		vertical-align: -0.22em;
	}
	.topics {
		display: flex;
		flex-wrap: wrap;
		gap: 2px;
		padding: var(--space-2) 10px 0;
	}
	.topics button {
		min-height: 0;
		padding: 5px 9px;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		font: 400 calc(11.5px * var(--ui-scale)) var(--mono);
		cursor: pointer;
	}
	.topics button[aria-pressed='true'] {
		color: var(--ink);
		background: var(--cursorbg);
		box-shadow: inset 0 0 0 1px var(--hairline);
	}
	.close:focus-visible,
	.topics button:focus-visible,
	.replay:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	.topics.dim button {
		opacity: 0.5;
	}
	.rows {
		min-height: calc(236px * var(--ui-scale));
		padding: 6px 22px 4px;
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.row {
		display: grid;
		grid-template-columns: calc(180px * var(--ui-scale)) minmax(0, 1fr);
		gap: 16px;
		padding: 6px 0;
		border-top: 1px solid color-mix(in srgb, var(--hairline) 55%, transparent);
		font: 400 calc(13.5px * var(--ui-scale)) / 1.4 var(--sans);
	}
	.row:first-child {
		border-top: 0;
	}
	.row > b {
		font-weight: 600;
	}
	.row > .keys {
		font: 600 calc(12.5px * var(--ui-scale)) / 1.5 var(--mono);
	}
	.where {
		display: block;
		margin-top: 1px;
		color: var(--muted);
		font: 400 calc(10.5px * var(--ui-scale)) var(--mono);
	}
	mark {
		border-radius: var(--radius-sm);
		background: color-mix(in srgb, var(--sage) 24%, transparent);
		color: inherit;
	}
	.none {
		margin: 0;
		padding: 10px 0;
		color: var(--muted);
	}
	.foot {
		display: flex;
		align-items: baseline;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 12px;
		padding: 10px 22px 12px;
		border-top: 1px solid var(--hairline);
		color: var(--muted);
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
	}
	.replay {
		padding: 0;
		border: 0;
		background: none;
		color: var(--muted);
		font: 400 calc(12px * var(--ui-scale)) var(--sans);
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}
	.sr {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
</style>
