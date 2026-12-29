<script lang="ts">
	import { prefs } from '$lib/app/prefs.svelte';
	import { app } from '$lib/app/state.svelte';
	import { isEscChord, type WithTarget } from '$lib/dom';

	function init(node: HTMLInputElement) {
		node.focus();
	}

	function keydown(e: WithTarget<KeyboardEvent, HTMLInputElement>) {
		e.stopPropagation();
		const input = e.currentTarget;
		if (e.key === 'Enter') {
			// a blank query is the query for everything
			app.overlay = null;
			app.openQuery(input.value);
		} else if (isEscChord(e)) {
			e.preventDefault();
			app.overlay = null;
		}
	}
</script>

{#if app.overlay === 'cmdline'}
	<div id="cmdline" class:strip={prefs.nav === 'strip'}>
		<span class="prompt">/</span>
		<input use:init onkeydown={keydown} spellcheck="false" aria-label="query" />
	</div>
{/if}

<style>
	#cmdline {
		position: fixed;
		left: var(--rail-w);
		right: 0;
		bottom: 0;
		display: flex;
		z-index: 640;
		height: var(--barh);
		align-items: center;
		gap: 6px;
		padding: 0 12px var(--safe-bottom);
		background: var(--ground);
		border-top: 1px solid var(--hairline);
		font: 400 calc(13px * var(--ui-scale)) var(--mono);
	}
	#cmdline.strip {
		left: 0;
	}
	.prompt {
		color: var(--electric);
	}
	input {
		flex: 1;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--ink);
		font: inherit;
	}
</style>
