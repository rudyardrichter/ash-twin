<script module lang="ts">
	// The read view unmounts this component for every edit session, and a shut
	// fold must stay shut on return.
	type FoldMemo = { closed: Record<number, boolean>; body: string | null };
	// memoOf runs in a $derived, where a reactive set() is an unsafe mutation.
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const memos = new Map<string, FoldMemo>();

	function memoOf(id: string): FoldMemo {
		const got = memos.get(id);
		if (got) return got;
		// A memo with no shut fold only keeps an old body in memory.
		for (const [k, v] of memos) {
			if (!Object.values(v.closed).some(Boolean)) memos.delete(k);
		}
		const fresh = $state<FoldMemo>({ closed: {}, body: null });
		memos.set(id, fresh);
		return fresh;
	}

	/** Elements that draw none of their block's source; a nested item is its own block. */
	export const chrome = (n: HTMLElement) =>
		n.dataset.line !== undefined ||
		['ordmark', 'cb', 'fold', 'fnlabel'].some((c) => n.classList.contains(c));
</script>

<script lang="ts">
	import { untrack } from 'svelte';

	import { remapFoldLines } from '$lib/app/folds';
	import { prefs } from '$lib/app/prefs.svelte';
	import { diffBodies } from '$lib/app/undo';
	import { targetEl } from '$lib/dom';
	import { inkOf } from '$lib/notes/author';
	import CheckGlyph from '$lib/notes/CheckGlyph.svelte';
	import { jumpFootnote, type FootnoteEnd } from '$lib/notes/fnjump';
	import ImageBlock from '$lib/notes/ImageBlock.svelte';
	import { kpLayout } from '$lib/notes/kp.svelte';
	import { installKpCopy } from '$lib/notes/kp-copy';
	import type { KpLine } from '$lib/notes/kp-layout';
	import {
		foldCounts,
		ordLabel,
		parseBlocks,
		softBreaks,
		type Inline,
		type ListItem
	} from '$lib/notes/md';
	import { notes } from '$lib/notes/store.svelte';
	import { caretAt, isJustified, renderedPrefix } from '$lib/notes/tap-prefix';
	import { selectionSampler } from './tap-selection';

	let {
		id,
		body,
		onlink,
		ontoggle,
		onblocktap
	}: {
		id: string;
		body: string;
		onlink: (title: string) => void;
		ontoggle?: (line: number) => void;
		/** The tapped block's first source line, the rendered text from its
		    start to the tap (undefined if the tap hit no text), its last source
		    line (a list item's, without its children), and whether the justifier set its text. */
		onblocktap?: (line: number, prefix?: string, lend?: number, justify?: boolean) => void;
	} = $props();

	const sel = selectionSampler();

	function tapBlock(e: MouseEvent) {
		if (!onblocktap || sel.active) return;
		const t = targetEl(e);
		if (t === null || t.closest('button, a, textarea')) return;
		const caret = caretAt(e.clientX, e.clientY);
		let el = t.closest('[data-line]');
		// a tap in the gap between blocks targets the container, not a block
		if (!el && caret) {
			const near = caret.node instanceof HTMLElement ? caret.node : caret.node.parentElement;
			el = near?.closest('[data-line]') ?? null;
		}
		if (!(el instanceof HTMLElement) || !el.dataset.line || !mdEl?.contains(el)) return;
		const prefix =
			caret?.node.nodeType === Node.TEXT_NODE
				? renderedPrefix(el, caret.node, caret.offset, chrome)
				: undefined;
		const line = parseInt(el.dataset.line, 10);
		const lend = el.dataset.lend ? parseInt(el.dataset.lend, 10) : line;
		onblocktap(line, prefix, lend, isJustified(el, chrome));
	}

	let kpProbe = $state<HTMLElement | null>(null);
	let kpWidth = $state(0);

	let shadedProbe = $state<HTMLElement | null>(null);

	/* The indent and the fold chip take from a row's measure, so each row
	   binds its own. */
	let rowWidth = $state<Record<number, number | undefined>>({});

	const blocks = $derived(parseBlocks(body));
	const drawn = (inline: Inline[]) => (prefs.breaks === 'on' ? inline : softBreaks(inline));
	const memo = $derived(memoOf(id));

	// A checkbox tap rewrites its fold's line and must not move or open the
	// fold. `$effect.pre`, so the remap runs before the new rows render.
	$effect.pre(() => {
		const m = memo;
		const next = body;
		untrack(() => {
			const e = m.body === null ? null : diffBodies(m.body, next);
			if (e) {
				const was = Object.keys(m.closed)
					.map(Number)
					.filter((l) => m.closed[l]);
				m.closed = Object.fromEntries(remapFoldLines(was, e).map((l) => [l, true]));
			}
			m.body = next;
		});
	});

	let mdEl = $state<HTMLElement | null>(null);

	$effect(() => {
		if (!mdEl) return;
		return installKpCopy(mdEl);
	});

	function jumpFn(attr: FootnoteEnd, label: string) {
		jumpFootnote(mdEl, attr, label);
	}
</script>

{#snippet inlines(parts: Inline[])}
	{#each parts as part, i (i)}{#if part.kind === 'code'}<code>{part.text}</code
			>{:else if part.kind === 'strong'}<strong>{@render inlines(part.children)}</strong
			>{:else if part.kind === 'em'}<em>{@render inlines(part.children)}</em
			>{:else if part.kind === 'del'}<del>{@render inlines(part.children)}</del
			><!-- eslint-disable svelte/no-navigation-without-resolve -- external URL, opens in a new tab -->{:else if part.kind === 'extlink'}<a
				class="extlink"
				href={part.href}
				target="_blank"
				rel="noopener noreferrer">{part.text}</a
			><!-- eslint-enable svelte/no-navigation-without-resolve -->{:else if part.kind === 'fnref'}<sup
				class="fnref"
				><button type="button" data-fnref={part.label} onclick={() => jumpFn('fndef', part.label)}
					>{part.label}</button
				></sup
			>{:else if part.kind === 'link'}{@const link = notes.linkState(part.title)}{@const ink =
				inkOf(link)}<button
				type="button"
				class="link"
				class:unresolved={link.kind === 'dangling'}
				class:author-ink={ink !== null}
				style:--author={ink}
				onclick={() => onlink(part.title)}>{part.text ?? part.title}</button
			>{:else if part.text.includes('\n')}{#each part.text.split('\n') as piece, k (k)}{#if k}<br
					/>{/if}{piece}{/each}{:else}{part.text}{/if}{/each}
{/snippet}

{#snippet probeInk()}<span>x</span><strong>x</strong><em>x</em><code>x</code><sup class="fnref"
		><button type="button" tabindex="-1">1</button></sup
	>{/snippet}

{#snippet typeset(kp: KpLine[] | null, toks: Inline[])}{#if kp}{#each kp as line, li (li)}<span
				class="kp-line"
				data-hyphen={line.hyphen ?? undefined}
				data-nl={line.nl ? '' : undefined}
				style:word-spacing="{line.spacing.toFixed(3)}px">{@render inlines(line.toks)}</span
			>{/each}{:else}{@render inlines(toks)}{/if}{/snippet}

{#snippet items(list: ListItem[], depth: number)}
	<ul>
		{#each list as item (item.line)}
			{@const fl = item.foldLine}
			{@const shut = fl !== null && memo.closed[fl]}
			{@const kp = kpLayout(item.inline, rowWidth[item.line] ?? 0, shut ? shadedProbe : kpProbe)}
			<li class:ord={item.ord !== null} class:todo={item.todo !== null} data-line={item.line}>
				{#if item.mark !== null}<span class="ordmark">{ordLabel(item.mark, depth)}</span>{/if}
				<div class="row">
					{#if item.todo !== null}<button
							type="button"
							class="cb"
							class:checked={item.todo}
							aria-pressed={item.todo}
							aria-label={item.todo ? 'mark not done' : 'mark done'}
							onclick={() => ontoggle?.(item.line)}
							>{#if item.todo}<CheckGlyph />{/if}</button
						>{/if}
					<span
						class="text"
						class:shaded={shut}
						class:done={item.todo === true}
						data-kp={kp ? '' : undefined}
						bind:clientWidth={rowWidth[item.line]}>{@render typeset(kp, item.inline)}</span
					>
					{#if fl !== null}
						{@const c = foldCounts(item.children)}
						{@const face = c.tasks ? `${c.done}/${c.tasks}` : `${c.descendants}`}
						<button
							type="button"
							class="fold"
							class:alldone={c.tasks > 0 && c.done === c.tasks}
							aria-expanded={!shut}
							aria-label="{shut ? 'unfold' : 'fold'} {face} {c.tasks ? 'tasks done' : 'items'}"
							onclick={() => (memo.closed[fl] = !memo.closed[fl])}>{face}</button
						>
					{/if}
				</div>
				{#if fl !== null && !shut}{@render items(item.children, depth + 1)}{/if}
			</li>
		{/each}
	</ul>
{/snippet}

<!-- a button per block would add hundreds of tab stops before the real controls -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="md" bind:this={mdEl} onpointerdown={sel.sample} onclick={tapBlock}>
	<p class="kp-probe" aria-hidden="true" bind:this={kpProbe} bind:clientWidth={kpWidth}>
		{@render probeInk()}
	</p>
	<!-- A shut row is italic, so its lines require their own probe. -->
	<p class="kp-probe text shaded" aria-hidden="true" bind:this={shadedProbe}>
		{@render probeInk()}
	</p>
	{#each blocks as block, i (i)}
		{#if block.kind === 'p'}
			{@const inline = drawn(block.inline)}
			{@const kp = kpLayout(inline, kpWidth, kpProbe)}
			<p data-kp={kp ? '' : undefined} data-line={block.line} data-lend={block.lend}>
				{@render typeset(kp, inline)}
			</p>
		{:else if block.kind === 'h'}
			<svelte:element this={`h${block.level}`} data-line={block.line}
				>{@render inlines(block.inline)}</svelte:element
			>
		{:else if block.kind === 'quote'}
			<blockquote data-line={block.line} data-lend={block.lend}>
				{@render inlines(drawn(block.inline))}
			</blockquote>
		{:else if block.kind === 'codeblock'}
			<pre data-line={block.line} data-lend={block.lend}><code>{block.text}</code></pre>
		{:else if block.kind === 'hr'}
			<hr data-line={block.line} />
		{:else if block.kind === 'fndef'}
			<div class="fndef" data-fndef={block.label} data-line={block.line}>
				<button
					type="button"
					class="fnlabel"
					aria-label="back to footnote reference {block.label}"
					onclick={() => jumpFn('fnref', block.label)}>{block.label}.</button
				>
				<span>{@render inlines(block.inline)}</span>
			</div>
		{:else if block.kind === 'image'}
			{#key block.name}
				<ImageBlock
					{block}
					note={id}
					attrs={{ 'data-line': block.line, 'data-lend': block.lend }}
				/>
			{/key}
		{:else if block.kind === 'table'}
			<div class="tablewrap" data-line={block.line} data-lend={block.lend}>
				<table>
					<thead>
						<tr>
							{#each block.head as cell, c (c)}
								<th class:num={block.num[c]} data-align={block.align[c] ?? undefined}
									>{@render inlines(cell)}</th
								>
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each block.rows as row, r (r)}
							<tr>
								{#each row as cell, c (c)}
									<td class:num={block.num[c]} data-align={block.align[c] ?? undefined}
										>{@render inlines(cell)}</td
									>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			{@render items(block.items, 0)}
		{/if}
	{/each}
</div>

<style>
	.md {
		/* the containing block of other people's carets */
		position: relative;
		font-family: var(--serif);
		/* Every prose size under .md must scale with --note-scale too; a heading's
		   scales with --heading-scale. */
		font-size: calc(1.0625rem * var(--note-scale));
		line-height: 1.65;
	}
	p {
		margin: 0 0 var(--space-4);
	}
	.md :global(.img-block) {
		margin: 0 0 var(--space-4);
	}
	/* laid out, so the justifier can read its styles and clientWidth */
	.md .kp-probe {
		visibility: hidden;
		height: 0;
		margin: 0;
		overflow: hidden;
	}
	ul {
		list-style: none;
		margin: 0 0 var(--space-4);
		padding-left: var(--space-4);
	}
	ul ul {
		margin-bottom: 0;
	}
	li {
		position: relative;
	}
	li::before {
		content: var(--bullet);
		position: absolute;
		left: calc(-1 * var(--space-4));
		color: var(--muted);
	}
	li.ord::before {
		content: none;
	}
	li.todo::before {
		content: none;
	}
	.ordmark {
		position: absolute;
		right: 100%;
		padding-right: var(--space-1);
		/* A smaller size would put the marker's baseline above the text's. */
		font-size: inherit;
		color: var(--muted);
	}
	/* No gap; `.cb` spaces itself with a margin, which its hang cancels. */
	.row {
		display: flex;
		align-items: baseline;
	}
	.text {
		flex: 1;
		/* Its width is the justifier's measure; the default `auto` would grow it
		   to the widest line set inside it. */
		min-width: 0;
	}
	.text.shaded {
		font-style: italic;
		color: var(--muted);
	}
	/* Centered on the first line; on the baseline the tick glyph would move
	   the box. */
	.cb {
		--box: 15px;
		position: relative;
		flex: none;
		align-self: flex-start;
		margin-top: calc((1lh - var(--box)) / 2);
		/* so `1lh` in `margin-top` is the text's line height */
		line-height: inherit;
		width: var(--box);
		height: var(--box);
		min-height: 0;
		padding: 0;
		border: 1px solid var(--muted);
		border-radius: var(--radius-sm);
		background: none;
		color: var(--sage);
		cursor: pointer;
		margin-right: var(--space-1);
	}
	/* The box hangs in the bullet's gutter; an ordered item's number fills it. */
	li.todo:not(.ord) > .row > .cb {
		margin-left: calc(-1 * (var(--box) + var(--space-1)));
	}
	.cb :global(svg) {
		display: block;
		width: 11px;
		height: 11px;
		/* the button's centering would split the slack into half-pixels */
		margin: 1px auto;
	}
	.cb.checked {
		background: var(--sage);
		border-color: var(--sage);
		color: var(--surface);
	}
	/* A halo that widens the tap target without covering the text. A taller one
	   would overlap the next row's, and a tap between would toggle the wrong box. */
	.cb::before {
		content: '';
		position: absolute;
		top: -6px;
		bottom: -6px;
		left: calc(-1 * var(--space-3));
		right: calc(-1 * var(--space-1));
	}
	.text.done {
		text-decoration: line-through;
		color: var(--muted);
	}
	del {
		color: var(--muted);
	}
	/* a done item's strike is the same drawn line kp.css gives a justified del */
	.text.done[data-kp] {
		text-decoration: none;
	}
	/* the line box spans the measure, so the strike must shrink to the text */
	.text.done[data-kp] .kp-line {
		position: relative;
		width: fit-content;
	}
	.text.done[data-kp] .kp-line::before {
		content: '';
		position: absolute;
		inset: 52% 0 auto;
		height: 1px;
		background: currentColor;
		pointer-events: none;
	}
	code {
		font-family: var(--mono);
		font-size: 0.85em;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		padding: 0 4px;
		/* not `anywhere`, so a code chip in a table cell widens its column */
		overflow-wrap: break-word;
	}
	.link {
		display: inline;
		min-height: 0;
		padding: var(--space-2) 2px;
		margin: calc(-1 * var(--space-2)) -2px;
		border: none;
		background: none;
		font: inherit;
		/* the UA resets word-spacing on buttons, leaving a justified line short */
		word-spacing: inherit;
		/* the UA centers a button's content, so a wrapped link centers its lines */
		text-align: inherit;
		color: var(--sage);
		--underline: color-mix(in srgb, var(--sage) 45%, transparent);
		text-decoration: underline;
		text-decoration-color: var(--underline);
		text-underline-offset: 3px;
		cursor: pointer;
	}
	.link.unresolved {
		color: var(--muted);
		text-decoration-style: dashed;
		cursor: default;
	}
	.link.author-ink {
		--underline: var(--author-rest);
	}
	.link.author-ink:hover {
		--underline: var(--author-full);
	}
	.extlink {
		color: var(--ink);
		--underline: color-mix(in srgb, var(--ink) 40%, transparent);
		text-decoration: underline;
		text-decoration-color: var(--underline);
		text-underline-offset: 3px;
	}
	/* inline-block like the button the UA blockifies, so both rules are at one
	   height. content-box keeps the rule off the halo padding, and 4px lifts it
	   to the native underline offset. */
	[data-kp] .link,
	[data-kp] .extlink {
		display: inline-block;
		text-decoration: none;
		background: linear-gradient(var(--underline), var(--underline)) no-repeat 0 calc(100% - 4px) /
			100% 1px content-box;
	}
	[data-kp] .link.unresolved {
		background-image: repeating-linear-gradient(
			to right,
			var(--underline) 0 4px,
			transparent 4px 7px
		);
	}
	sup.fnref {
		line-height: 0;
	}
	sup.fnref button,
	.fndef .fnlabel {
		display: inline;
		min-height: 0;
		border: none;
		background: none;
		padding: var(--space-2) 2px;
		margin: calc(-1 * var(--space-2)) -2px;
		font: 600 0.78em var(--mono);
		color: var(--sage);
		cursor: pointer;
	}
	sup.fnref button::before {
		content: '[';
	}
	sup.fnref button::after {
		content: ']';
	}
	.fndef {
		font-size: 0.85em;
		color: var(--muted);
		margin: 0 0 var(--space-2);
	}
	.fndef .fnlabel {
		font-size: calc(0.8rem * var(--note-scale));
		margin-right: 2px;
	}
	h1,
	h2,
	h3,
	h4,
	h5,
	h6 {
		font-family: var(--serif-h);
		line-height: 1.3;
		margin: var(--space-4) 0 var(--space-2);
	}
	h1 {
		font-size: calc(1.328125rem * var(--heading-scale));
	}
	h2 {
		font-size: calc(1.221875rem * var(--heading-scale));
	}
	h3,
	h4,
	h5,
	h6 {
		font-size: calc(1.115625rem * var(--heading-scale));
	}
	blockquote {
		margin: 0 0 var(--space-4);
		padding: 2px 0 2px var(--space-3);
		border-left: 2px solid var(--hairline);
		color: var(--muted);
	}
	pre {
		margin: 0 0 var(--space-4);
		padding: var(--space-3);
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		overflow-x: auto;
		font: 400 calc(0.8rem * var(--note-scale))/1.55 var(--mono);
	}
	pre code {
		border: none;
		background: none;
		padding: 0;
		font: inherit;
	}
	hr {
		border: 0;
		border-top: 1px solid var(--hairline);
		margin: var(--space-4) 0;
	}
	.fold {
		position: relative;
		margin-left: var(--space-2);
		/* above the next li, which paints later and would cover the halo */
		z-index: 1;
		/* base.css's `--tap-target` floor would cover the neighboring rows */
		min-height: 0;
		min-width: var(--tap-target);
		align-self: stretch;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 0 var(--space-3);
		border: none;
		background: none;
		font: 400 calc(0.75rem * var(--ui-scale)) var(--mono);
		/* not faded; a faded chip needs hover to find, and touch has none */
		color: var(--muted);
		cursor: pointer;
	}
	.fold.alldone {
		color: var(--sage);
	}
	.fold::before {
		content: '';
		position: absolute;
		inset: -6px 0;
	}
</style>
