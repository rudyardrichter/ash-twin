<!-- Each run is a text node, so a title can't inject markup. -->
<script lang="ts">
	import { notice } from '$lib/app/notice.svelte';
</script>

{#if notice.parts.length}{#each notice.parts as part, i (i)}{#if part.title}<span class="title"
				>{part.text}</span
			>{:else}{part.text}{/if}{/each}{:else}{notice.text}{/if}

<style>
	.title {
		display: inline-block;
		max-width: 28ch;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		vertical-align: bottom;
		font: normal 600 1em var(--sans);
		color: var(--ink);
	}
</style>
