<script lang="ts">
	import type { SettingsRow } from '$lib/app/settings';
	import type { WithTarget } from '$lib/dom';

	import SettingsSample from './SettingsSample.svelte';

	let { row }: { row: SettingsRow } = $props();

	const n = $derived(row.options.length);
	const cols = $derived(row.kind === 'face' ? Math.ceil(n / Math.ceil(n / 4)) : n);

	let groove = $state<HTMLElement | null>(null);
	let pressed = false;

	// Measured per event, because a pick on Interface size resizes the groove under the pointer.
	function indexAt(e: PointerEvent): number {
		const r = groove!.getBoundingClientRect();
		const c = Math.min(cols - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * cols)));
		const lines = Math.ceil(n / cols);
		const l = Math.min(
			lines - 1,
			Math.max(0, Math.floor(((e.clientY - r.top) / r.height) * lines))
		);
		return Math.min(n - 1, l * cols + c);
	}

	function pick(i: number) {
		if (i !== row.current) row.set(i);
	}

	/* A touch picks on release, or the start of a scroll through the sheet
	   would pick whatever groove it began on. */
	function down(e: WithTarget<PointerEvent, HTMLDivElement>) {
		if (e.button !== 0) return;
		pressed = true;
		if (e.pointerType !== 'touch') {
			e.currentTarget.setPointerCapture(e.pointerId);
			pick(indexAt(e));
		}
	}
	function move(e: PointerEvent) {
		if (pressed && e.pointerType !== 'touch' && e.buttons === 1) pick(indexAt(e));
	}
	function up(e: PointerEvent) {
		if (pressed && e.pointerType === 'touch') pick(indexAt(e));
		pressed = false;
	}

	$effect(() => {
		void row.current;
		if (groove?.contains(document.activeElement))
			groove.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
	});
</script>

<div
	class="groove"
	role="radiogroup"
	aria-label={row.label}
	tabindex="-1"
	style:--cols={cols}
	style:--lines={Math.ceil(n / cols)}
	style:--col={row.current % cols}
	style:--line={Math.floor(row.current / cols)}
	onpointerdown={down}
	onpointermove={move}
	onpointerup={up}
	onpointercancel={() => (pressed = false)}
	bind:this={groove}
>
	<span class="slip" aria-hidden="true"></span>
	{#each row.options as name, i (i)}
		<button
			type="button"
			class="seg"
			class:def={i === row.def}
			role="radio"
			aria-checked={i === row.current}
			tabindex={i === row.current ? 0 : -1}
			onclick={(e) => {
				// a click with no press behind it, as a screen reader sends; a press picked already
				if (e.detail === 0) pick(i);
			}}
			onkeydown={(e) => {
				// keys.ts cancels Space, which would leave a focused radio unpickable
				if (e.key === ' ') {
					e.preventDefault();
					e.stopPropagation();
					pick(i);
				}
			}}
		>
			<SettingsSample {row} {i} />
			<span class="name" class:mono={row.kind === 'size'}>{name}</span>
		</button>
	{/each}
</div>

<style>
	.groove {
		--pad: 3px;
		--gap: 2px;
		position: relative;
		display: grid;
		grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
		grid-auto-rows: 1fr;
		gap: var(--gap);
		padding: var(--pad);
		border-radius: var(--radius-md);
		background: var(--well);
		box-shadow: inset 0 1px 2px var(--sheet-shadow);
		touch-action: pan-y;
		user-select: none;
		-webkit-user-select: none;
	}
	.slip {
		position: absolute;
		top: var(--pad);
		left: var(--pad);
		width: calc((100% - 2 * var(--pad) - (var(--cols) - 1) * var(--gap)) / var(--cols));
		height: calc((100% - 2 * var(--pad) - (var(--lines) - 1) * var(--gap)) / var(--lines));
		transform: translate(
			calc(var(--col) * (100% + var(--gap))),
			calc(var(--line) * (100% + var(--gap)))
		);
		border: 1px solid var(--hairline);
		border-radius: calc(var(--radius-md) - var(--pad));
		background: var(--surface);
		box-shadow:
			0 1px 1px var(--sheet-shadow),
			0 3px 8px -3px var(--sheet-shadow);
		transition: transform var(--duration-fast) var(--ease-out);
		pointer-events: none;
	}
	.seg {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: flex-end;
		gap: 2px;
		min-width: 0;
		min-height: var(--tap-target);
		padding: var(--space-1) 2px calc(5px * var(--box-scale));
		border: 0;
		border-radius: calc(var(--radius-md) - var(--pad));
		background: none;
		color: var(--muted);
		font: 500 calc(12.5px * var(--ui-scale)) / 1.2 var(--sans);
		cursor: pointer;
	}
	.seg:hover,
	.seg[aria-checked='true'] {
		color: var(--ink);
	}
	.seg:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	.seg.def::after {
		content: '';
		position: absolute;
		top: 5px;
		right: 6px;
		width: 4px;
		height: 4px;
		border-radius: 50%;
		background: var(--muted);
	}
	.name {
		position: relative;
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.name.mono {
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
	}
</style>
