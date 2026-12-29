<script lang="ts">
	import { app } from '$lib/app/state.svelte';
</script>

{#if app.hints}
	{#each app.hints as h (h.letter)}
		<div class="hint" style:left="{h.x}px" style:top="{h.y}px">
			{h.letter}
		</div>
	{/each}
{/if}

<style>
	.hint {
		position: fixed;
		/* (x, y) is the link's left edge, at the vertical center of its first line */
		transform: translate(calc(-100% - var(--space-1)), -50%);
		z-index: 620;
		/* line-height must stay unitless; a px value pins the chip's background
		   while the glyph scales under text-only zoom, spilling the letter out */
		font: 600 calc(13px * var(--ui-scale))/1.27 var(--mono);
		color: var(--surface);
		background: var(--electric);
		border-radius: var(--radius-sm);
		padding: 0 calc(var(--space-1) * 0.75);
		pointer-events: none;
	}
</style>
