<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';

	import { color } from '$lib/app/color.svelte';
	import { search } from '$lib/mobile/search.svelte';

	import { tapLight } from '$lib/haptics';
	import { notes } from '$lib/notes/store.svelte';
	import { tagCounts } from '$lib/notes/tags';

	import BottomSheet from '$lib/components/BottomSheet.svelte';

	let { open = $bindable(false) }: { open?: boolean } = $props();

	// The rail is on every screen, so only scan while the sheet is open. Not
	// cleared on close, or the sheet would shrink during its slide-down.
	let rows = $state<{
		everything: number;
		pins: { q: string; n: number | null }[];
		tags: { tag: string; n: number }[];
	} | null>(null);
	$effect(() => {
		if (!open) return;
		const all = notes.all;
		rows = {
			everything: all.length,
			pins: color.pins.map((q) => ({ q, n: notes.count(q) })),
			// the same order as the list's chip rail
			tags: tagCounts(all).sort((a, b) => a.tag.localeCompare(b.tag))
		};
	});

	const onList = $derived(page.url.pathname === '/m/notes');
	const filter = $derived(onList ? page.url.searchParams.get('f') : null);

	function tapped() {
		void tapLight();
		open = false;
	}

	function pinTapped(q: string) {
		tapped();
		search.query(q);
		if (page.url.pathname !== '/m/notes') void goto(resolve('/m/notes'));
	}
</script>

<BottomSheet bind:open>
	{#if rows}
		<!-- on the list a tap replaces the history entry, as a chip's does; from
		     another screen it pushes one, so OS back returns there -->
		<div class="pinned" data-sveltekit-replacestate={onList ? '' : 'off'}>
			<div class="label">pinned</div>
			<a href={resolve('/m/notes')} class:on={onList && filter === null} onclick={tapped}>
				<span class="q">everything</span><span class="count">{rows.everything}</span>
			</a>
			{#each rows.pins as p (p.q)}
				<button
					type="button"
					class:on={search.open && search.q === p.q}
					onclick={() => pinTapped(p.q)}
				>
					<span class="q">{p.q}</span>{#if p.n !== null}<span class="count">{p.n}</span>{/if}
				</button>
			{/each}
			{#if rows.tags.length}
				<div class="label">tags</div>
				{#each rows.tags as t (t.tag)}
					<a
						href="{resolve('/m/notes')}?f={encodeURIComponent(t.tag)}"
						class:on={filter === t.tag}
						onclick={tapped}
					>
						<span class="q">{t.tag}</span><span class="count">{t.n}</span>
					</a>
				{/each}
			{/if}
		</div>
	{/if}
</BottomSheet>

<style>
	:global(section.sheet:has(.pinned)) {
		background: var(--surface);
	}
	.pinned {
		display: flex;
		flex-direction: column;
		padding: 0 var(--space-4) var(--space-5);
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.label {
		font: 400 calc(0.625rem * var(--ui-scale)) var(--mono);
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--muted);
		padding: var(--space-2) 0;
	}
	a,
	button {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-3);
		min-height: var(--tap-target);
		padding: 0 var(--space-2);
		color: var(--ink);
		text-decoration: none;
		border-radius: var(--radius-sm);
	}
	button {
		border: 0;
		background: none;
		font: inherit;
		text-align: left;
	}
	a:active,
	button:active {
		background: var(--cursorbg);
	}
	.on .q {
		color: var(--sage);
	}
	.q {
		font: 400 calc(0.875rem * var(--ui-scale)) var(--mono);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.count {
		font: 400 calc(0.75rem * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
</style>
