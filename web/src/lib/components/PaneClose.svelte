<script lang="ts">
	let { onclick, reserved = false }: { onclick: () => void; reserved?: boolean } = $props();
</script>

<!-- the host header must have no right padding. This button is the bar's right edge. -->
<button type="button" class="close" class:reserved aria-label="close pane" {onclick}>
	<svg viewBox="0 0 44 44" aria-hidden="true">
		<line x1="9" y1="9" x2="35" y2="35" />
		<line x1="35" y1="9" x2="9" y2="35" />
	</svg>
</button>

<style>
	.close {
		position: relative;
		z-index: 2;
		flex: none;
		margin-left: auto;
		width: var(--barh);
		height: 100%;
		min-height: 0;
		padding: 0;
		border: 0;
		border-radius: 0;
		background: none;
		color: var(--muted);
		cursor: pointer;
	}
	/* visibility keeps the hidden button's width, so the header's text doesn't move */
	.close.reserved {
		visibility: hidden;
	}
	.close svg {
		display: block;
		width: 100%;
		height: 100%;
		stroke: currentColor;
		stroke-width: 1.5;
		stroke-linecap: round;
		transition: transform var(--duration-fast) var(--ease-out);
	}
	.close line {
		vector-effect: non-scaling-stroke;
	}
	@media (hover: hover) {
		.close svg {
			transform: scale(0.6);
		}
		.close:hover svg,
		.close:focus-visible svg {
			transform: none;
		}
	}
	/* the pane clips overflow, so the ring draws inside the button */
	.close:focus-visible {
		outline: 2px solid var(--electric);
		outline-offset: -2px;
	}
	.close:hover {
		color: var(--ink);
	}
</style>
