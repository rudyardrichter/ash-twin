<!-- Reads "offline", never "unsaved"; edits are durable locally. -->
<script lang="ts">
	import { onMount } from 'svelte';

	import { sync } from '$lib/notes/docs-chunk';
	import { saves } from '$lib/notes/saves';

	import { clearKeyboard } from './keyboard';
	import { shell } from './shell.svelte';

	onMount(() => saves.quietWhile(() => sync.offline));
</script>

{#if sync.offline}
	<div class="strip" class:floor={shell.editing} role="status" use:clearKeyboard={'transform'}>
		<span class="dot" aria-hidden="true"></span>offline
	</div>
{/if}

<style>
	.strip {
		position: relative;
		z-index: var(--z-nav);
		flex: none;
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: 0.45rem 10px;
		border-top: 1px solid var(--hairline);
		background: color-mix(in srgb, var(--brass) 14%, var(--ground));
		font: 400 calc(11.5px * var(--ui-scale)) var(--mono);
		color: var(--ink);
	}
	/* The rail or the search bar below clears the home indicator's inset.
	   While editing neither is there. */
	.floor {
		padding-bottom: calc(0.45rem + var(--safe-foot, var(--safe-bottom)));
	}
	.dot {
		flex: none;
		width: 6px;
		height: 6px;
		border-radius: var(--radius-full);
		background: var(--brass);
	}
</style>
