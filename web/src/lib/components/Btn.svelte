<script lang="ts">
	import type { HTMLButtonAttributes } from 'svelte/elements';

	let {
		quiet = false,
		go = false,
		danger = false,
		children,
		...rest
	}: HTMLButtonAttributes & {
		quiet?: boolean;
		go?: boolean;
		danger?: boolean;
	} = $props();
</script>

<button type="button" class="btn" class:quiet class:go class:danger {...rest}
	>{@render children?.()}</button
>

<style>
	.btn {
		min-height: calc(28px * var(--box-scale));
		padding: 0 calc(10px * var(--box-scale));
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: none;
		color: var(--ink);
		font: var(--text-xs) var(--mono);
		white-space: nowrap;
		cursor: pointer;
	}
	.quiet {
		border-color: transparent;
		color: var(--muted);
	}
	.go {
		border-color: var(--ink);
	}
	.danger {
		border-color: var(--bad);
		color: var(--bad);
	}
	.btn:hover:not(:disabled) {
		border-color: var(--muted);
	}
	.btn:disabled {
		color: var(--muted);
		cursor: default;
	}
	.quiet:disabled {
		opacity: 0.4;
	}
	.btn:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	@media (pointer: coarse) {
		.btn {
			min-height: var(--tap-target);
			padding: 0 calc(14px * var(--box-scale));
			font-size: calc(13px * var(--ui-scale));
		}
	}
</style>
