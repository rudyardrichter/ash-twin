<!-- Mount this outside any element with a transform. -->
<script lang="ts">
	import { onMount } from 'svelte';

	import { surfaceError } from '$lib/app/errors';
	import { session } from '$lib/auth/session.svelte';
	import { isReportChord } from '$lib/dom';

	import { reporting, type ShellFacts } from './reporting.svelte';

	let { facts }: { facts: () => ShellFacts } = $props();

	type Card = typeof import('./Report.svelte').default;
	let Report = $state.raw<Card | null>(null);
	$effect(() => {
		if (!reporting.open || Report) return;
		void import('./Report.svelte').then(
			(m) => (Report = m.default),
			(err: unknown) => {
				reporting.close();
				surfaceError("The report form didn't load.")(err);
			}
		);
	});
	// The tool blocks each press outside it, so nobody could sign in.
	$effect(() => {
		if (session.required) reporting.close();
	});
	onMount(() => () => reporting.close());

	interface Tool {
		keydown: (e: KeyboardEvent) => void;
		press: (e: Event) => void;
	}
	let tool = $state<Tool>();

	/** What acts on the page, or edits a note, while the tool is open. */
	const PRESSES = [
		'pointerdown',
		'pointerup',
		'mousedown',
		'mouseup',
		'click',
		'dblclick',
		'auxclick',
		'contextmenu',
		'touchstart',
		'touchend',
		'dragstart',
		'drop',
		'beforeinput',
		'paste',
		'cut'
	];

	function keydown(e: KeyboardEvent) {
		if (!isReportChord(e)) return tool?.keydown(e);
		e.preventDefault();
		e.stopImmediatePropagation();
		if (e.repeat) return;
		if (reporting.open) reporting.close();
		else reporting.start();
	}

	// Registered with the shell, not with the tool, so they run before the
	// window listeners of a menu that is already open.
	onMount(() => {
		const press = (e: Event) => tool?.press(e);
		const options = { capture: true, passive: false };
		window.addEventListener('keydown', keydown, options);
		for (const type of PRESSES) window.addEventListener(type, press, options);
		return () => {
			window.removeEventListener('keydown', keydown, options);
			for (const type of PRESSES) window.removeEventListener(type, press, options);
		};
	});
</script>

{#if reporting.open && Report}
	<Report bind:this={tool} {facts} />
{/if}
