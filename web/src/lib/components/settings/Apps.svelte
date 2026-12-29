<script module lang="ts">
	import type { ConnectedApp } from '$lib/auth/apert';

	/** Must match the stops the template draws. */
	export const stops = (rows: ConnectedApp[] | null): number => rows?.length ?? 0;
</script>

<script lang="ts">
	import { apps, disconnectApp } from '$lib/auth/account.svelte';
	import { ageSince } from '$lib/notes/age';

	import Btn from '../Btn.svelte';
	import Part, { SEP, type StopProps } from './Part.svelte';

	let { stop, armed, twice }: StopProps = $props();

	const ago = ageSince();

	/** The page can be open at another origin of the server, where an app can't connect. */
	async function publicAddress(): Promise<string> {
		const res = await fetch('/.well-known/oauth-protected-resource/mcp');
		return ((await res.json()) as { resource: string }).resource;
	}

	const dates = (app: ConnectedApp) =>
		`connected ${ago(app.created_at)}` +
		(app.last_used_at === null ? '' : `${SEP}used ${ago(app.last_used_at)}`);

	function disconnect(id: string) {
		if (twice(id)) void disconnectApp(id);
	}
</script>

<Part title="Connected apps" failed={apps.failed}>
	{#if apps.rows}
		{#each apps.rows as app, i (app.id)}
			<div {...stop(i)} class={[stop(i).class, { off: app.reuse_detected_at !== null }]}>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					<path d="M5.5 2v3M10.5 2v3M3.5 5h9v2.5a4.5 4.5 0 0 1-9 0zM8 12v2" />
				</svg>
				<div class="what">
					<!-- The app chose its name. -->
					<b><bdi>{app.client_name}</bdi></b>
					{#if app.reuse_detected_at === null}
						<span>{dates(app)}</span>
					{:else}
						<span>disconnected {ago(app.reuse_detected_at)}</span>
					{/if}
				</div>
				{#if app.reuse_detected_at === null}
					<Btn quiet={armed !== app.id} go={armed === app.id} onclick={() => disconnect(app.id)}>
						{armed === app.id ? 'disconnect?' : 'disconnect'}
					</Btn>
				{/if}
			</div>
			{#if app.reuse_detected_at !== null}
				<p>
					Someone may have copied this app's access, so Ash Twin disconnected it. They could have
					read your notes, except private ones. You can connect the app again.
				</p>
			{/if}
		{:else}
			{#await publicAddress() then address}
				<p>
					To let Claude read your notes, add this address as a connector in Claude:
					<code>{address}</code>
				</p>
			{:catch}
				<p>Ash Twin couldn't load the address for apps. Please try again in a few minutes.</p>
			{/await}
		{/each}
	{/if}
</Part>

<style>
	p {
		margin: 0;
		padding: var(--space-1) var(--space-4) var(--space-2);
		font: calc(12px * var(--ui-scale)) / 1.5 var(--sans);
		color: var(--muted);
	}
	code {
		font-family: var(--mono);
		color: var(--ink);
		overflow-wrap: anywhere;
		user-select: all;
	}
</style>
