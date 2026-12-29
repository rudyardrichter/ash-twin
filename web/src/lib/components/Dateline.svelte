<!-- Each surface wraps this in the target that opens the meta card. -->
<script lang="ts">
	import { untrack } from 'svelte';

	import { age } from '$lib/notes/age';
	import { lastHand, personOf } from '$lib/notes/author';
	import { notes } from '$lib/notes/store.svelte';
	import type { Note } from '$lib/notes/types';

	let { note }: { note: Note } = $props();

	const hand = $derived(lastHand(note));

	// the neighbors response only lists the owners of notes visible to the viewer
	$effect(() => {
		const by = note.updated_by;
		if (by !== undefined && notes.me !== null && personOf(by) === null)
			untrack(() => void notes.learn([by]));
	});
</script>

{#if hand.by}<span class="who author-ink" style:--author={hand.by.color}>{hand.by.name}</span>
	{hand.verb}{:else}{hand.verb}{/if} <time datetime={note.updated_at}>{age(note.updated_at)}</time>

<style>
	.who {
		padding: 0 0.22em;
		border-radius: var(--radius-sm);
		background: var(--author-wash);
		color: var(--author-full);
		font: italic 400 1.17em/1 var(--serif);
	}
</style>
