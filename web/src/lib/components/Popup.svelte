<script lang="ts">
	import { onMount, type Snippet } from 'svelte';

	import { isEscChord } from '$lib/dom';

	import Btn from './Btn.svelte';

	interface Button {
		label: string;
		press?: () => void;
		go?: boolean;
		danger?: boolean;
		disabled?: boolean;
		/** Its press leaves the popup open. */
		stays?: boolean;
	}

	let {
		title,
		width,
		buttons,
		opener,
		start,
		onclose,
		children
	}: {
		title: string;
		width: string;
		buttons: Button[];
		opener: HTMLElement;
		/** Where focus starts (the first button by default). */
		start?: HTMLElement | null;
		onclose: () => void;
		children: Snippet;
	} = $props();

	let dialog = $state<HTMLDialogElement | null>(null);
	let closed = false;

	function close(press?: () => void) {
		if (closed) return;
		closed = true;
		dialog?.close();
		opener.focus();
		onclose();
		press?.();
	}

	/** Closes the popup without a press, as after a `stays` button. */
	export const shut = () => close();

	onMount(() => {
		dialog?.showModal();
		(start ?? dialog?.querySelector<HTMLElement>('.end button'))?.focus();
	});

	// keys.ts and the settings sheet act on any key that reaches them.
	function keydown(e: KeyboardEvent) {
		e.stopPropagation();
		if (isEscChord(e)) {
			e.preventDefault();
			close();
		}
		// The Enter that opened the popup, still held, would press its first button.
		else if (e.key === 'Enter' && e.repeat) e.preventDefault();
	}

	/* A click on the popup's text leaves the focus on the page, whose keys never
	   reach the dialog. Keys from inside must pass to the popup's handlers. */
	function onkeydowncapture(e: KeyboardEvent) {
		if (!(e.target instanceof Node && dialog?.contains(e.target))) keydown(e);
	}

	// `.box` must cover the dialog; a click on the dialog outside `.box` closes the popup.
	function click(e: MouseEvent) {
		if (e.target === dialog) close();
	}
</script>

<svelte:window {onkeydowncapture} />

<dialog
	data-private
	bind:this={dialog}
	aria-label={title}
	style:--width={width}
	onkeydown={keydown}
	onclick={click}
	onclose={() => close()}
>
	<div class="box">
		<h3>{title}</h3>
		<div class="text">{@render children()}</div>
		<div class="end">
			{#each buttons as b (b.label)}
				<Btn
					go={b.go}
					danger={b.danger}
					disabled={b.disabled}
					onclick={() => (b.stays ? b.press?.() : close(b.press))}
				>
					{b.label}
				</Btn>
			{/each}
		</div>
	</div>
</dialog>

<style>
	dialog {
		box-sizing: border-box;
		width: min(var(--width), calc(100% - 28px));
		max-width: none;
		max-height: none;
		/* the app's reset zeroes the margin that centers a dialog */
		margin: auto;
		padding: 0;
		overflow: hidden;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		background: var(--surface);
		color: var(--ink);
		box-shadow: 0 14px 40px var(--sheet-shadow);
	}
	dialog::backdrop {
		background: rgb(0 0 0 / 0.22);
	}
	.box {
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		max-height: calc(100dvh - 30px);
		padding: var(--space-4);
	}
	h3 {
		flex: none;
		margin: 0 0 6px;
		font: 600 calc(15px * var(--ui-scale)) var(--sans);
	}
	.text {
		min-height: 0;
		margin-bottom: 14px;
		overflow-y: auto;
		overscroll-behavior: contain;
		font: calc(13.5px * var(--ui-scale)) / 1.5 var(--sans);
	}
	.end {
		flex: none;
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: var(--space-2);
	}
</style>
