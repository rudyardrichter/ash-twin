<!-- SettingsList styles the heading as it styles a group's. -->
<script module lang="ts">
	import type { HTMLAttributes } from 'svelte/elements';

	export interface StopProps {
		stop: (i: number) => HTMLAttributes<HTMLElement>;
		armed: string | null;
		/** True on the second press of the button with this id. */
		twice: (id: string) => boolean;
	}

	export const SEP = ' · ';
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';

	let {
		title,
		failed,
		children
	}: {
		title: string;
		failed: string | null;
		children: Snippet;
	} = $props();
</script>

<section class="part">
	<h3>{title}</h3>
	{@render children()}
	{#if failed}
		<p class="alert" role="alert">{failed}</p>
	{/if}
</section>

<style>
	.part {
		padding-bottom: var(--space-2);
		border-top: 1px solid var(--hairline);
	}
	.part :global(.row) {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
		min-height: calc(40px * var(--box-scale));
		padding: var(--space-1) var(--space-4);
	}
	.part :global(.row > svg) {
		flex: none;
		width: var(--icon-col);
		height: calc(14px * var(--ui-scale));
		margin-right: calc(var(--icon-gap) - var(--space-2));
		fill: none;
		stroke: currentColor;
		stroke-width: 1.5;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.part :global(.row.off > svg) {
		opacity: 0.4;
	}
	@media (pointer: coarse) {
		.part :global(.row.two .what) {
			flex: 1 0 calc(100% - var(--icon-col) - var(--icon-gap) - var(--space-2));
		}
		.part :global(.row.two > .btn) {
			padding-inline: calc(10px * var(--box-scale));
		}
		.part :global(.row.two > .btn:first-of-type) {
			margin-left: calc(var(--icon-col) + var(--icon-gap));
		}
	}
	.part :global(.what) {
		flex: 1;
		min-width: 0;
	}
	.part :global(.what :is(b, span)) {
		display: block;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.part :global(.what b) {
		font: 500 calc(13.5px * var(--ui-scale)) var(--sans);
		color: var(--ink);
	}
	.part :global(.what span) {
		font: calc(11.5px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
	.part :global(.here) {
		color: var(--sage);
	}
	.part :global(.what input) {
		box-sizing: border-box;
		width: 100%;
		padding: 1px var(--space-1);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--ground);
		color: var(--ink);
		font-family: var(--sans);
		font-weight: 500;
	}
	.part :global(.what input:focus-visible) {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	/* Leave the font size to base.css on a touch screen. */
	@media (pointer: fine) {
		.part :global(.what input) {
			font-size: calc(13.5px * var(--ui-scale));
		}
	}
	.alert {
		margin: 0;
		padding: var(--space-1) var(--space-4);
		font-size: calc(13px * var(--ui-scale));
		color: var(--bad);
	}
</style>
