<script lang="ts">
	import { notice } from '$lib/app/notice.svelte';
	import NoticeText from '$lib/components/NoticeText.svelte';
	import { sheetLift } from '$lib/components/sheet-lift.svelte';

	import { clearKeyboard } from './keyboard';
</script>

{#if notice.text}
	<div
		class="notice"
		class:over-sheet={sheetLift() > 0}
		style:--sheet-top={`${sheetLift()}px`}
		role="status"
		use:clearKeyboard={'transform'}
	>
		<NoticeText />
	</div>
{/if}

<style>
	/* Positioned against the shell's main, which ends above the search bar and
	   the nav. */
	.notice {
		position: absolute;
		left: var(--space-4);
		right: var(--space-4);
		bottom: var(--space-3);
		z-index: var(--z-toast);
		padding: var(--space-2) var(--space-3);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--ground);
		box-shadow: 0 2px 6px -3px var(--sheet-shadow);
		font: italic 400 calc(0.75rem * var(--ui-scale)) var(--mono);
		color: var(--muted);
		pointer-events: none;
	}
	/* Under a line that stays, not over it. */
	:global(.floaterr) ~ .notice:not(.over-sheet) {
		position: relative;
		inset: auto;
		margin: var(--space-2) var(--space-4) var(--space-3);
	}
	/* Fixed, like the sheet, so `--sheet-top` puts it on the sheet's top edge. */
	.notice.over-sheet {
		position: fixed;
		bottom: calc(var(--sheet-top) + var(--space-3));
	}
</style>
