<script lang="ts">
	import { notes } from '$lib/notes/store.svelte';

	let { retry = () => void notes.load() }: { retry?: () => void } = $props();
</script>

<div class="load-error" role="alert">
	<p>couldn't load your notes</p>
	<code>{notes.error}</code>
	<button type="button" onclick={retry}>retry</button>
</div>

<style>
	.load-error {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: var(--space-2);
		margin: auto;
		padding: var(--space-6) var(--space-4);
		text-align: center;
	}
	p {
		margin: 0;
		font-size: var(--text-sm);
		color: var(--ink);
	}
	code {
		font: 400 var(--text-xs) var(--mono);
		color: var(--muted);
		opacity: 0.75;
		overflow-wrap: anywhere;
	}
	button {
		margin-top: var(--space-2);
		font: 400 var(--text-xs) var(--mono);
		color: var(--ink);
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		padding: var(--space-1) var(--space-4);
		min-height: 0;
		cursor: pointer;
	}
	button:hover {
		border-color: var(--muted);
	}
	@media (pointer: coarse) {
		button {
			min-height: var(--tap-target);
		}
	}
</style>
