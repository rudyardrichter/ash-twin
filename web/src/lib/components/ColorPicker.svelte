<script lang="ts">
	import { hueHex, MACHINERY, PALETTE } from '$lib/app/color.svelte';
	import Crest from '$lib/nomai/Crest.svelte';

	let {
		hue,
		onpick,
		handle,
		title
	}: {
		hue: number;
		/** A swatch fires at once, the slider only on release; a drag is dozens
		    of hues, and each pick may be a server write. */
		onpick: (hue: number) => void;
		handle: string;
		title: string;
	} = $props();

	const isPreset = (h: number) => PALETTE.some(([, p]) => p === h);

	// A new `hue` resets the slide, released or not, since a drag that ends
	// where it began doesn't fire a change event.
	let sliding = $derived<number | null>((void hue, null));
	const shown = $derived(sliding ?? hue);
	let custom = $state(false);
	// The saved hue and not the slid one, or a drag across a preset would
	// unmount the slider under the pointer and never fire its change.
	const open = $derived(custom || !isPreset(hue));
	let dragged = false;

	const SKIP = MACHINERY.to - MACHINERY.from + 1;
	const hueAt = (pos: number) => (pos < MACHINERY.from ? pos : pos + SKIP);
	const posOf = (hue: number) => (hue < MACHINERY.from ? hue : hue - SKIP);
	const MAX = 359 - SKIP;
	const track = `linear-gradient(to right, ${[
		0,
		60,
		120,
		180,
		MACHINERY.from - 1,
		MACHINERY.to + 1,
		300,
		359
	]
		.map((h) => `hsl(${h} 50% 50%) ${((posOf(h) / MAX) * 100).toFixed(1)}%`)
		.join(', ')})`;
</script>

<div class="picker" style="--hue: {shown}">
	<div class="swatches" role="radiogroup" aria-label="color">
		{#each PALETTE as [name, h] (h)}
			<button
				type="button"
				class="swatch"
				role="radio"
				aria-checked={shown === h}
				aria-label={name}
				style="--hue: {h}"
				onclick={() => {
					sliding = null;
					onpick(h);
				}}
			></button>
		{/each}
		{#if isPreset(shown)}
			<button type="button" class="custom" aria-expanded={custom} onclick={() => (custom = !custom)}
				>Custom…</button
			>
		{:else}
			<button
				type="button"
				class="swatch"
				role="radio"
				aria-checked="true"
				aria-label="custom {shown}°"
			></button>
		{/if}
	</div>

	{#if open}
		<input
			class="hue"
			type="range"
			min="0"
			max={MAX}
			style:--track={track}
			value={posOf(shown)}
			aria-label="hue"
			aria-valuetext="{shown}°"
			onpointerdown={() => (dragged = true)}
			oninput={(e) => (sliding = hueAt(e.currentTarget.valueAsNumber))}
			onchange={(e) => {
				if (sliding !== null) onpick(sliding);
				sliding = null;
				// A focused slider keeps every key from the settings panel's keymap,
				// and its arrows save a degree a press.
				if (dragged) e.currentTarget.blur();
				dragged = false;
			}}
		/>
	{/if}

	<div class="preview">
		<Crest seed="profile-{handle}" {title} author={{ name: handle, color: hueHex(shown) }}>
			{#snippet sizer()}<span class="name">{title}</span>{/snippet}
		</Crest>
		<span class="name">{title}</span>
	</div>
</div>

<style>
	.picker {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}
	.swatches {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-1);
	}
	/* --swatch lets a dense panel shrink the dots below a tap target */
	.swatch {
		width: var(--swatch, var(--tap-target));
		height: var(--swatch, var(--tap-target));
		min-height: 0;
		padding: 3px;
		border: 2px solid transparent;
		border-radius: 50%;
		background: light-dark(hsl(var(--hue) 50% 45%), hsl(var(--hue) 50% 62%)) content-box;
		cursor: pointer;
	}
	.swatch[aria-checked='true'] {
		border-color: var(--ink);
	}
	.swatch:focus-visible,
	.custom:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: 2px;
	}
	.custom {
		margin-left: var(--space-2);
		min-height: var(--swatch, var(--tap-target));
		padding: 0;
		font: inherit;
		font-size: calc(13px * var(--ui-scale));
		color: var(--muted);
		background: none;
		border: 0;
		text-decoration: underline;
		cursor: pointer;
	}
	.custom:hover {
		color: var(--ink);
	}
	.picker .hue {
		width: 100%;
		min-height: 0;
		height: calc(24px * var(--box-scale));
		margin: 0;
		padding: 0;
		border: 0;
		background: var(--track);
		border-radius: var(--radius-full);
		cursor: pointer;
		-webkit-appearance: none;
		appearance: none;
	}
	.picker .hue::-webkit-slider-thumb {
		width: calc(26px * var(--box-scale));
		height: calc(26px * var(--box-scale));
		border: 2px solid var(--ink);
		border-radius: 50%;
		background: var(--surface);
		box-shadow: 0 1px 3px var(--sheet-shadow);
		-webkit-appearance: none;
		appearance: none;
	}
	.picker .hue::-moz-range-thumb {
		width: calc(26px * var(--box-scale));
		height: calc(26px * var(--box-scale));
		border: 2px solid var(--ink);
		border-radius: 50%;
		background: var(--surface);
		box-shadow: 0 1px 3px var(--sheet-shadow);
	}
	@media (pointer: coarse) {
		.picker .hue {
			height: var(--tap-target);
		}
	}
	.picker .hue:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: 2px;
	}
	.preview {
		--teg-fade-paper: var(--surface);
		position: relative;
		overflow: hidden;
		height: calc(64px * var(--box-scale));
		display: flex;
		align-items: center;
		padding-inline: var(--space-3);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--surface);
	}
	.preview > .name {
		position: relative;
		z-index: 2;
	}
	.name {
		font: 500 calc(1.125rem * var(--title-scale)) var(--serif-t);
		color: light-dark(hsl(var(--hue) 50% 38%), hsl(var(--hue) 50% 68%));
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
</style>
