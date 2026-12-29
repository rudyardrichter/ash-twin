<script lang="ts">
	import type { NavAction } from '$lib/app/surfaces/rail.svelte';

	let { name }: { name: NavAction } = $props();
</script>

<svg viewBox="0 0 24 24" aria-hidden="true">
	{#if name === 'all'}
		<path
			d="M12 6.5c-1.8-1.6-4.6-2-8-1.2v13.5c3.4-.8 6.2-.4 8 1.2c1.8-1.6 4.6-2 8-1.2v-13.5c-3.4-.8-6.2-.4-8 1.2z"
		/>
		<path d="M12 6.5v13.5" />
	{:else if name === 'search'}
		<path d="M6.1 4.2L4 7.8l10.85 6.25.5-.9 3.05 1.75 1.05-1.8-3-1.75.5-.9z" />
		<path d="M9.15 5.95L7.05 9.55" /><path d="M10.95 11.8L7.35 20.5" />
		<path d="M10.95 11.8l3.6 8.7" />
	{:else if name === 'new note'}
		<path
			d="M12.5 5H6a1.5 1.5 0 0 0-1.5 1.5V18A1.5 1.5 0 0 0 6 19.5h12a1.5 1.5 0 0 0 1.5-1.5v-6.5"
		/>
		<path d="M17.5 3.8l2.7 2.7-8.2 8.2H9.3v-2.7z" />
	{:else if name === 'pin'}
		<path d="M9 3h6l-1 6 4 4H6l4-4-1-6Z" /><path d="M12 13v8" />
	{:else if name === 'report'}
		<path d="M8 10.5a4 4 0 0 1 8 0v4.5a4 4 0 0 1-8 0z" /><path d="M12 11v8" />
		<path d="M9.7 7L8 4.5M14.3 7L16 4.5" />
		<path d="M8 10.5L4.5 8.5M8 13.5H4M8 16.5l-3.5 2.5M16 10.5l3.5-2M16 13.5h4M16 16.5l3.5 2.5" />
	{:else if name === 'help'}
		<circle cx="12" cy="12" r="9" />
		<path d="M9.6 9.3a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.4" /><path d="M12 17h.01" />
	{:else}
		<path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" />
		<circle cx="9" cy="17" r="2" />
	{/if}
</svg>

<style>
	svg {
		flex: none;
		width: var(--icon-size, 20px);
		height: var(--icon-size, 20px);
		fill: none;
		stroke: currentColor;
		stroke-width: var(--icon-stroke, 1.6);
		stroke-linecap: round;
		stroke-linejoin: round;
	}
</style>
