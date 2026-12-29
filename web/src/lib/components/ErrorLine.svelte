<!-- The line of a press that failed. Its first sentence says what failed, and the
     rest says what to do. -->
<script lang="ts">
	let { line }: { line: string } = $props();

	const cut = $derived(line.indexOf('. ') + 1);
</script>

<p class="err" role="alert">
	<svg viewBox="0 0 16 16" aria-hidden="true">
		<path d="M8 2.3 14.4 13.2H1.6ZM8 6.6v3.1M8 11.5v.1" />
	</svg>
	<span>
		{#if cut > 0}<b>{line.slice(0, cut)}</b>{line.slice(cut)}
		{:else}<b>{line}</b>{/if}
	</span>
</p>

<style>
	.err {
		display: flex;
		gap: 7px;
		margin: 9px 0 0;
		font: calc(13px * var(--ui-scale)) / 1.45 var(--sans);
		color: var(--bad);
	}
	svg {
		flex: none;
		width: 14px;
		height: 14px;
		margin-top: 2px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	b {
		font-weight: 600;
	}
</style>
