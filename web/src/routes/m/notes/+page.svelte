<!-- Search is in the bottom bar (SearchBar), and this page only reads its query. -->
<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';

	import { search } from '$lib/mobile/search.svelte';
	import { age } from '$lib/notes/age';
	import { withOwners } from '$lib/notes/author';
	import { now } from '$lib/notes/clock.svelte';
	import { classify, freeText, normalize } from '$lib/notes/query';
	import { perNote } from '$lib/notes/per-note';
	import { hitOf, previewLine, snippetFor } from '$lib/notes/snippet';
	import { notes } from '$lib/notes/store.svelte';
	import type { Hit } from '$lib/notes/types';

	import LoadError from '$lib/components/LoadError.svelte';
	import Who from '$lib/components/Who.svelte';
	import TagChips from '$lib/mobile/TagChips.svelte';

	/** In the URL, so a tag chip on a note links to the filtered list. */
	const filter = $derived(page.url.searchParams.get('f'));

	const asked = $derived(freeText(classify(search.q)));
	/** Free text has no result yet, which isn't the same as no hits. */
	const unanswered = $derived(asked !== null && !notes.indexed);

	const plainRow = perNote((n) => hitOf(n, previewLine(n.body)));

	/** The same row object while its note and the text are the same, so a
	    keystroke only draws again the rows that changed. */
	const row = $derived.by(() => {
		if (asked === null) return plainRow;
		const snippet = snippetFor(asked);
		return perNote((n) => hitOf(n, snippet(n.body)));
	});

	const rows = $derived.by((): Hit[] => {
		const source = notes.match(search.q).map(row);
		if (search.open) return source;
		const f = filter;
		// A saved address can have `?f=-`, which shows every note.
		return f && f !== '-' ? source.filter((r) => r.tags.includes(f)) : source;
	});

	const emptyLine = $derived(
		notes.all.length === 0 && !normalize(search.q)
			? 'Tap new note to write your first note.'
			: 'No notes match.'
	);
</script>

<div class="list">
	<!-- the search bar has its own chip rail, and only one shows at a time -->
	<header>
		{#if !search.open}<TagChips />{/if}
	</header>
	<ul>
		<!-- above the rows, since captures adopted after the failure aren't the corpus -->
		{#if notes.error}<li><LoadError /></li>{/if}
		{#each withOwners(rows) as r (r.id)}
			<li>
				<a href={resolve('/m/n/[id]', { id: r.id })}>
					<div class="l1">
						<span class="t" class:draft-label={r.draft}>{r.title}</span>
						<span class="age"
							>{#if r.by}<Who id={r.by} />&nbsp;{/if}{age(r.updated_at, now())}</span
						>
					</div>
					{#if r.snippet}<div class="l2">{r.snippet}</div>{/if}
				</a>
			</li>
		{:else}
			{#if notes.loaded && !unanswered}
				<li class="empty">{emptyLine}</li>
			{/if}
		{/each}
	</ul>
</div>

<style>
	.list {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	header {
		position: sticky;
		top: 0;
		z-index: var(--z-nav);
		background: var(--ground);
		padding: calc(var(--space-2) + var(--safe-top)) var(--space-4) var(--space-2);
		border-bottom: 1px solid var(--hairline);
	}
	/* This header is the list's only status-bar inset, so it must keep its top
	   padding even with no chips to show. */
	header:not(:has(:global(*))) {
		padding: var(--safe-top) 0 0;
		border-bottom: 0;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0 0 var(--space-6);
	}
	li a {
		display: block;
		padding: var(--space-3) var(--space-4);
		border-bottom: 1px solid var(--hairline);
		color: inherit;
		text-decoration: none;
	}
	.l1 {
		display: flex;
		align-items: baseline;
		gap: var(--space-3);
	}
	.t {
		flex: 1;
		min-width: 0;
		font-family: var(--list-face);
		font-size: calc(1.0625rem * var(--list-scale));
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	:global(html[data-list-titles='sans']) .t {
		font-size: calc(1rem * var(--list-scale));
		font-weight: 600;
	}
	.age {
		--who-size: calc(0.78125rem * var(--list-scale));
		flex: none;
		font: 400 calc(0.75rem * var(--list-scale)) var(--mono);
		color: var(--muted);
	}
	.l2 {
		margin-top: 2px;
		font-size: calc(0.875rem * var(--list-scale));
		color: var(--muted);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.empty {
		padding: var(--space-6) var(--space-4);
		text-align: center;
		font: 400 calc(0.8125rem * var(--ui-scale)) var(--sans);
		color: var(--muted);
	}
</style>
