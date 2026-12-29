<script lang="ts">
	import type { Snippet } from 'svelte';

	let { children, modal = false }: { children: Snippet; modal?: boolean } = $props();

	let frame = $state<HTMLElement>();

	$effect(() => {
		if (modal) frame?.querySelector<HTMLElement>('.primary')?.focus();
	});
</script>

<svelte:head><title>Ash Twin</title></svelte:head>

<!-- In a modal, keydown stops here, or the desktop grammar, which listens on
     window, would edit the notes under the dialog. -->
<svelte:element
	this={modal ? 'div' : 'main'}
	bind:this={frame}
	class="frame"
	class:modal
	role={modal ? 'dialog' : undefined}
	aria-modal={modal ? 'true' : undefined}
	aria-label={modal ? 'Sign in' : undefined}
	onkeydown={modal ? (e: KeyboardEvent) => e.stopPropagation() : undefined}
>
	<div class="card">
		<p class="mark">Ash Twin</p>
		{@render children()}
	</div>
</svelte:element>

<style>
	.frame {
		position: fixed;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: calc(var(--space-6) + var(--safe-top)) var(--space-4)
			calc(var(--space-6) + var(--safe-bottom));
		overflow-y: auto;
		overscroll-behavior: contain;
		font-family: var(--sans);
		font-size: var(--text-base);
		background: var(--ground);
		color: var(--ink);
	}
	.modal {
		z-index: 700;
		background: rgb(0 0 0 / 0.4);
	}
	.card {
		width: min(360px, 100%);
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}
	.modal .card {
		padding: var(--space-6);
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 12px 40px var(--sheet-shadow);
	}
	.mark {
		font: 400 calc(0.625rem * var(--ui-scale)) var(--mono);
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.card :global(p) {
		margin: 0;
		line-height: 1.5;
	}
	.card :global(.primary) {
		min-height: var(--tap-target);
		padding: var(--space-2) var(--space-4);
		font: 500 var(--text-base) var(--sans);
		color: var(--ground);
		background: var(--ink);
		border: 0;
		border-radius: var(--radius-sm);
		cursor: pointer;
	}
	.card :global(.primary:disabled) {
		opacity: 0.6;
		cursor: default;
	}
	.card :global(.link) {
		align-self: flex-start;
		min-height: var(--tap-target);
		padding: 0;
		font: inherit;
		color: var(--muted);
		background: none;
		border: 0;
		text-decoration: underline;
		cursor: pointer;
	}
	.card :global(.error) {
		color: var(--bad);
	}
	.card :global(.error .detail) {
		display: block;
		margin-top: var(--space-1);
		font: 400 calc(0.6875rem * var(--ui-scale)) var(--mono);
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.card :global(:is(.primary, .link):focus-visible) {
		outline: 2px solid var(--sage);
		outline-offset: 2px;
	}
</style>
