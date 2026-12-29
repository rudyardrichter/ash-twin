<script module lang="ts">
	/** One set for every instance, because one unknown owner can be in many
	    rows of a list. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request bookkeeping, never rendered
	const asked = new Set<string>();
</script>

<script lang="ts">
	import { untrack } from 'svelte';

	import { personOf } from '$lib/notes/author';
	import { notes } from '$lib/notes/store.svelte';

	let { id }: { id: string } = $props();

	const who = $derived(personOf(id));

	// before the first neighbors answer, nobody is known, the viewer included
	$effect(() => {
		if (who === null && notes.me !== null && !asked.has(id)) {
			asked.add(id);
			untrack(() => void notes.learn([id]));
		}
	});
</script>

{#if who}<span class="who author-ink" style:--author={who.color}>{who.name}</span>{/if}

<style>
	.who {
		padding: 0 0.22em;
		border-radius: var(--radius-sm);
		background: var(--author-wash);
		color: var(--author-full);
		font: italic 400 var(--who-size, 1.17em) / 1 var(--serif);
	}
</style>
