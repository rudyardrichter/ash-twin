<script lang="ts">
	import { untrack } from 'svelte';

	import { pageInk, personOf } from '$lib/notes/author';
	import { notes } from '$lib/notes/store.svelte';
	import type { Taken } from '$lib/notes/title';

	let {
		holder,
		lasting = false,
		stacked = false,
		canLink,
		onopen,
		onlink,
		onchoose
	}: {
		holder: Taken;
		/** The note's standing, read later, rather than the moment its title committed. */
		lasting?: boolean;
		/** The actions on a line of their own, for touch screens. */
		stacked?: boolean;
		canLink: boolean;
		onopen: () => void;
		onlink: () => void;
		onchoose?: () => void;
	} = $props();

	/** An expression, because template whitespace beside a tag collapses away. */
	const SEP = ' · ';

	const own = $derived(notes.owns(holder));
	const ink = $derived(pageInk(holder));
	const whose = $derived.by(() => {
		if (own) return 'already your page';
		const p = personOf(holder.owner);
		return p ? `${p.name}'s page` : "someone else's page";
	});

	$effect(() => {
		const owner = holder.owner;
		if (!own && notes.me !== null && personOf(owner) === null)
			untrack(() => void notes.learn([owner]));
	});
</script>

{#snippet held()}<button
		type="button"
		class="held"
		class:author-ink={ink !== null}
		style:--author={ink}
		onclick={onopen}>{holder.title}</button
	>{/snippet}

{#snippet acts()}{#if canLink}<button type="button" class="act" onclick={onlink}>link to it</button
		>{/if}{#if canLink && onchoose && !stacked}{SEP}{/if}{#if onchoose}<button
			type="button"
			class="act"
			onclick={onchoose}>choose another title</button
		>{/if}{/snippet}

<div class="taken" class:stacked role="status">
	{#if lasting}
		titled {@render held()}, which is {whose}{#if canLink || onchoose}{SEP}{@render acts()}{/if}
	{:else}
		{@render held()} is {whose}.
		{#if stacked}<span class="acts">{@render acts()}</span>{:else}{@render acts()}{/if}
	{/if}
</div>

<style>
	.taken {
		flex: none;
		font: 400 calc(0.6875rem * var(--ui-scale)) / 1.6 var(--mono);
		color: var(--muted);
	}
	.stacked {
		font-size: calc(0.75rem * var(--ui-scale));
		line-height: 1.55;
	}
	/* inline words in a sentence, not tap targets of their own */
	button {
		min-height: 0;
		padding: 0;
		border: 0;
		background: none;
		font: inherit;
		cursor: pointer;
	}
	.held {
		color: var(--sage);
		border-bottom: 1px solid color-mix(in srgb, var(--sage) 45%, transparent);
	}
	.held:hover {
		border-bottom-color: var(--sage);
	}
	.held.author-ink {
		border-bottom-color: var(--author-rest);
	}
	.held.author-ink:hover {
		border-bottom-color: var(--author-full);
	}
	.act {
		color: var(--ink);
		border-bottom: 1px solid var(--hairline);
		white-space: nowrap;
	}
	.acts {
		display: flex;
		gap: 12px;
		margin-top: 4px;
	}
</style>
