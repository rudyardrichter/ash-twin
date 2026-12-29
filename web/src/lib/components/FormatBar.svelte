<script lang="ts">
	import { NO_FORMATS, watchFormats } from '$lib/app/format';
	import type { FormatEditor } from '$lib/app/state.svelte';
	import FormatButtons from './FormatButtons.svelte';

	let { editor }: { editor: FormatEditor | null } = $props();
	let now = $state(NO_FORMATS);

	$effect(() => (editor ? watchFormats(editor, (f) => (now = f)) : undefined));
</script>

<!-- no height, so the bar covers the body's foot instead of pushing the backlinks down -->
<div class="anchor">
	<!-- a press anywhere on the bar must not move focus, which would end the session -->
	<div
		class="format-bar"
		role="toolbar"
		aria-label="format"
		tabindex="-1"
		onmousedown={(e) => e.preventDefault()}
	>
		<FormatButtons {editor} {now} set="marks" />
		<span class="kinds">
			<span class="sep" aria-hidden="true"></span>
			<FormatButtons {editor} {now} set="kinds" />
		</span>
	</div>
</div>

<style>
	.anchor {
		position: relative;
		/* above the body's peer carets */
		z-index: 1;
		flex: none;
		height: 0;
		container-type: inline-size;
		/* one button's width (FormatButtons' .fb), so an em in the query below is one button */
		font-size: calc(30px * var(--box-scale));
	}
	.format-bar {
		box-sizing: border-box;
		position: absolute;
		left: 50%;
		bottom: calc(14px * var(--box-scale) + var(--safe-bottom));
		display: flex;
		align-items: center;
		gap: 2px;
		/* without max-content, `left: 50%` limits the bar to half the pane's width */
		width: max-content;
		max-width: calc(100% - 16px);
		padding: 4px;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 8px 24px var(--sheet-shadow);
		transform: translateX(-50%);
		animation: rise var(--duration-fast) var(--ease-out);
	}
	.format-bar :global(.fb),
	.sep {
		flex: none;
	}
	.kinds {
		display: contents;
	}
	.sep {
		width: 1px;
		align-self: stretch;
		margin: 5px 4px;
		background: var(--hairline);
	}
	@media not (pointer: coarse) {
		@container (width < calc(14em + 63px)) {
			.kinds {
				display: none;
			}
		}
	}
	/* a touch screen may have no keyboard and no right-click, so the row scrolls instead */
	@media (pointer: coarse) {
		.format-bar {
			overflow-x: auto;
			scrollbar-width: none;
		}
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translate(-50%, 6px);
		}
	}
</style>
