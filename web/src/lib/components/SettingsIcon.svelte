<script module lang="ts">
	import type { SettingsPage, SettingsRow } from '$lib/app/settings';

	type Name = SettingsPage | SettingsRow['key'];

	const BODY = 'M4 6h16M4 10h16M4 14h16M4 18h9';
	const HEADING = 'M6.5 5v14M17.5 5v14M6.5 12h11';
	const TITLE = 'M5 8V5h14v3M12 5v14M9 19h6';
	const LIST = 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01';
	const APP =
		'M5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5v-11A1.5 1.5 0 0 1 5.5 5zM4 9.5h16';

	/** The rows and pages that the phone shows. */
	export const ICONS: Partial<Record<Name, string>> = {
		fonts: 'M3 18L8 6l5 12M4.7 14h6.6M20.5 15a2.75 3 0 1 1-5.5 0a2.75 3 0 0 1 5.5 0M20.5 12v6',
		sizes: 'M2.5 19l3-7.5l3 7.5M3.6 16.4h3.8M10.5 19L16 5l5.5 14M12.4 14.2h7.2',
		layout:
			'M7 3.5h10A1.5 1.5 0 0 1 18.5 5v14a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5zM9 8h6M9 12h6M9 16h3',
		appearance:
			'M12 3.5a8.5 8.5 0 0 0 0 17c1.4 0 2-1 1.6-2.2c-.5-1.5.4-2.8 2-2.8h1.9a3 3 0 0 0 3-3c0-5-3.8-9-8.5-9zM7.5 12.5h.01M9 8.5h.01M13.5 7.3h.01M17 10h.01',
		account: 'M15.5 8a3.5 3.5 0 1 1-7 0a3.5 3.5 0 0 1 7 0M5 20a7 6.5 0 0 1 14 0',
		serif: BODY,
		noteSize: BODY,
		serifH: HEADING,
		headingSize: HEADING,
		serifT: TITLE,
		titleSize: TITLE,
		listTitles: LIST,
		listSize: LIST,
		sans: APP,
		uiSize: APP,
		justify: 'M4 4v16M20 4v16M8 8h8M8 12h8M8 16h8',
		breaks: 'M20 5v6a3 3 0 0 1-3 3H5M9 10l-4 4l4 4',
		bullets:
			'M7.5 7.5a2 2 0 1 1-4 0a2 2 0 0 1 4 0M7.5 16.5a2 2 0 1 1-4 0a2 2 0 0 1 4 0M11.5 7.5H20M11.5 16.5H20',
		tables:
			'M5.5 5h13A1.5 1.5 0 0 1 20 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5v-11A1.5 1.5 0 0 1 5.5 5zM4 9.7h16M4 14.3h16M10 5v14',
		theme: 'M19.5 14.2A8 8 0 1 1 9.8 4.5a6.3 6.3 0 0 0 9.7 9.7z',
		uiBox: 'M14 4h6v6M20 4l-6.5 6.5M10 20H4v-6M4 20l6.5-6.5',
		color: 'M12 3.5c3.5 4 6 7 6 10.3a6 6 0 0 1-12 0c0-3.3 2.5-6.3 6-10.3z'
	};
</script>

<script lang="ts">
	let { name }: { name: Name } = $props();
</script>

<svg viewBox="0 0 24 24" aria-hidden="true"><path d={ICONS[name]} /></svg>

<style>
	svg {
		flex: none;
		width: calc(20px * var(--ui-scale));
		height: calc(20px * var(--ui-scale));
		fill: none;
		stroke: var(--muted);
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
</style>
