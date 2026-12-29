<script lang="ts">
	// Entering a mode must not shift what you're reading.
	import { onMount } from 'svelte';

	import { notice } from '$lib/app/notice.svelte';
	import NoticeText from '$lib/components/NoticeText.svelte';
	import { prefs } from '$lib/app/prefs.svelte';
	import { app } from '$lib/app/state.svelte';
	import { HINTS, tour } from '$lib/app/tour.svelte';
	import { sync } from '$lib/notes/docs-chunk';
	import { saves } from '$lib/notes/saves';
	import { followed } from '$lib/notes/together.svelte';

	let { unavailable = false }: { unavailable?: boolean } = $props();

	onMount(() => saves.quietWhile(() => sync.offline));

	const showcmd = $derived(app.grammar.showcmd);
	const hint = $derived(tour.next === null ? undefined : HINTS[tour.next]);
</script>

<!-- It outranks every overlay in z, so on the `/` bar it would paint over
     the query being typed. -->
{#if !app.overlay}
	<!-- Right-anchored, so a tag that appears doesn't move the mode chip. -->
	<div id="modeline">
		{#if hint}
			<span class="tag hint"><b>{hint[0]}</b>{hint[1]}</span>
		{/if}
		{#if showcmd}
			<span class="tag">{showcmd}</span>
		{/if}
		{#if followed.name !== null}
			<span class="tag following" role="status">following {followed.name}</span>
		{/if}
		<!-- Reads "offline", never "unsaved"; edits are durable locally. -->
		{#if sync.offline}
			<span class="tag offline" role="status">offline</span>
		{/if}
		{#if unavailable}
			<span class="tag offline" role="status">not available offline</span>
		{/if}
		<!-- A failed action, self-clearing. Never a pending state. -->
		{#if notice.text}
			<span class="tag notice" role="status"><NoticeText /></span>
		{/if}
		{#if app.mode !== 'reader' && prefs.vim === 'on'}
			<span class="mode" class:caution={app.mode !== 'normal'}>{app.mode.toUpperCase()}</span>
		{/if}
	</div>
{/if}

<style>
	#modeline {
		position: fixed;
		right: var(--space-2);
		/* an iPad, which has a home indicator, gets this surface and not /m */
		bottom: calc(var(--space-2) + var(--safe-bottom));
		display: flex;
		align-items: center;
		gap: var(--space-1);
		/* above the folder gutter's sheets, which go up to z 799 */
		z-index: 800;
		pointer-events: none;
		font: 400 calc(11.5px * var(--ui-scale)) var(--mono);
	}
	.mode,
	.tag {
		padding: 1px 8px 2px;
		border-radius: var(--radius-sm);
		box-shadow: 0 2px 6px -3px var(--sheet-shadow);
	}
	/* The chip has the cursor's color. --brass-fill, not --brass; light brass
	   behind 11.5px text fails AA contrast. */
	.mode {
		color: var(--surface);
		background: var(--electric);
	}
	.mode.caution {
		background: var(--brass-fill);
	}
	/* opaque, since these are over note text and not on a bar of their own */
	.tag {
		background: var(--ground);
		color: var(--ink);
	}
	.hint {
		color: var(--muted);
	}
	.hint b {
		font-weight: 500;
		color: var(--ink);
		margin-right: var(--space-2);
	}
	.following {
		color: var(--electric);
	}
	.offline,
	.notice {
		font-style: italic;
		color: var(--muted);
	}
</style>
