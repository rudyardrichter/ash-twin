<script lang="ts">
	import { chordLabel, KIND_BUTTONS, MARK_BUTTONS, type FormatButton } from '$lib/app/format';
	import { selectionBar } from '$lib/app/selection-format.svelte';
	import type { FormatEditor } from '$lib/app/state.svelte';
	import { isKind, isLink, type FormatCmd, type Formats } from '$lib/notes/format';

	let {
		editor,
		now,
		set,
		onrun
	}: {
		editor: FormatEditor | null;
		now: Formats;
		set: 'marks' | 'kinds';
		onrun?: () => void;
	} = $props();

	const buttons = $derived(set === 'marks' ? MARK_BUTTONS : KIND_BUTTONS);

	const on = (cmd: FormatCmd) =>
		isKind(cmd) ? now.kind === cmd : !isLink(cmd) && now.marks.includes(cmd);

	function run(b: FormatButton) {
		if (!editor) return;
		editor.format(b.cmd);
		onrun?.();
	}

	// in the reader the note link's chord is the palette's, and a typed [[ replaces the selection
	const reader = $derived(editor !== null && selectionBar.shown?.editor === editor);

	const tip = (b: FormatButton) => {
		const keys = [b.chord && chordLabel(b.chord), b.hint].filter(Boolean).join(' ');
		return keys && !(reader && b.cmd === 'link') ? `${b.label}  ${keys}` : b.label;
	};
</script>

{#each buttons as b (b.cmd)}
	<button
		type="button"
		class="fb"
		class:on={on(b.cmd)}
		aria-label={b.label}
		aria-pressed={isLink(b.cmd) ? undefined : on(b.cmd)}
		data-tip={tip(b)}
		tabindex="-1"
		disabled={!editor || now.kind === null || (set === 'kinds' && now.kind === 'other')}
		onmousedown={(e) => e.preventDefault()}
		onclick={() => run(b)}
	>
		{#if b.cmd === 'strong'}<span class="g-b">B</span>
		{:else if b.cmd === 'em'}<span class="g-i">I</span>
		{:else if b.cmd === 'del'}<span class="g-s">S</span>
		{:else if b.cmd === 'code'}<span class="g-c">&lt;/&gt;</span>
		{:else if b.cmd === 'extlink'}<svg
				viewBox="0 0 16 16"
				aria-hidden="true"
				fill="none"
				stroke="currentColor"
				stroke-width="1.4"
				><g transform="rotate(-45 8 8)"
					><rect x="1.2" y="5.4" width="7.8" height="5.2" rx="2.6" /><rect
						x="7"
						y="5.4"
						width="7.8"
						height="5.2"
						rx="2.6"
					/></g
				></svg
			>
		{:else if b.cmd === 'link'}<svg
				viewBox="0 0 16 16"
				aria-hidden="true"
				fill="none"
				stroke="currentColor"
				stroke-width="1.4"
				stroke-linecap="round"
				stroke-linejoin="round"
				><path
					d="M5.8 4.6V3a1.2 1.2 0 0 1 1.2-1.2h4l3.4 3.4V13a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 13v-1.6"
				/><path d="M10.8 2v3.4h3.4" /><path d="M1.2 8h9M8 5.8L10.2 8 8 10.2" /></svg
			>
		{:else if b.cmd === 'p'}<span class="g-k">¶</span>
		{:else if b.cmd === 'h1' || b.cmd === 'h2' || b.cmd === 'h3'}<span class="g-h"
				>H<sub>{b.cmd[1]}</sub></span
			>
		{:else if b.cmd === 'ul'}<svg viewBox="0 0 16 16" aria-hidden="true"
				><g fill="currentColor"
					><circle cx="3" cy="4" r="1.2" /><circle cx="3" cy="8" r="1.2" /><circle
						cx="3"
						cy="12"
						r="1.2"
					/></g
				><path
					d="M6.5 4h7M6.5 8h7M6.5 12h7"
					stroke="currentColor"
					stroke-width="1.4"
					stroke-linecap="round"
				/></svg
			>
		{:else if b.cmd === 'ol'}<span class="g-h">1.</span>
		{:else if b.cmd === 'todo'}<svg
				viewBox="0 0 16 16"
				aria-hidden="true"
				fill="none"
				stroke="currentColor"
				stroke-width="1.4"
				stroke-linecap="round"
				stroke-linejoin="round"
				><rect x="2.5" y="2.5" width="11" height="11" rx="2.2" /><path
					d="M5.3 8.2l1.9 1.9 3.6-4"
				/></svg
			>
		{:else if b.cmd === 'quote'}<svg
				viewBox="0 0 16 16"
				aria-hidden="true"
				fill="none"
				stroke="currentColor"
				stroke-linecap="round"
				><path d="M3 3v10" stroke-width="2" /><path
					d="M6.5 5h7M6.5 8h7M6.5 11h4.5"
					stroke-width="1.4"
				/></svg
			>
		{/if}
	</button>
{/each}

<style>
	.fb {
		position: relative;
		display: grid;
		place-items: center;
		width: calc(30px * var(--box-scale));
		height: calc(30px * var(--box-scale));
		min-height: 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		cursor: pointer;
	}
	@media (pointer: coarse) {
		.fb {
			width: var(--tap-target);
			height: var(--tap-target);
		}
	}
	.fb:hover:not(:disabled) {
		color: var(--ink);
		background: var(--cursorbg);
	}
	.fb.on {
		color: var(--ink);
		background: var(--well);
		box-shadow: inset 0 0 0 1px var(--hairline);
	}
	.fb:disabled {
		opacity: 0.4;
		cursor: default;
	}
	svg {
		width: calc(16px * var(--ui-scale));
		height: calc(16px * var(--ui-scale));
	}
	.g-b {
		font: 700 calc(16px * var(--ui-scale)) / 1 var(--serif);
	}
	.g-i {
		font: italic 400 calc(17px * var(--ui-scale)) / 1 var(--serif);
	}
	.g-s {
		font: 400 calc(16px * var(--ui-scale)) / 1 var(--serif);
		text-decoration: line-through;
	}
	.g-c {
		font: 400 calc(11.5px * var(--ui-scale)) / 1 var(--mono);
	}
	.g-k {
		font: 500 calc(14px * var(--ui-scale)) / 1 var(--serif);
	}
	.g-h {
		font: 600 calc(12.5px * var(--ui-scale)) / 1 var(--sans);
	}
	.g-h sub {
		font-size: 0.72em;
		vertical-align: -0.2em;
	}
	.fb[data-tip]::after {
		content: attr(data-tip);
		position: absolute;
		bottom: calc(100% + 8px);
		left: 50%;
		transform: translateX(-50%);
		padding: 3px 7px;
		border-radius: var(--radius-sm);
		background: var(--ink);
		color: var(--surface);
		font: 400 calc(11px * var(--ui-scale)) / 1.3 var(--mono);
		white-space: pre;
		pointer-events: none;
		opacity: 0;
		transition: opacity var(--duration-fast) var(--ease-out);
	}
	.fb[data-tip]:hover::after {
		opacity: 1;
		transition-delay: 350ms;
	}
</style>
