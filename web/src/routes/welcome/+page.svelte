<script lang="ts">
	import { onMount } from 'svelte';

	import { getPrefs } from '$lib/api/client';
	import { color, defaultHue } from '$lib/app/color.svelte';
	import { dropRejection } from '$lib/app/errors';
	import AuthFrame from '$lib/auth/AuthFrame.svelte';
	import { remembered } from '$lib/auth/remembered';
	import ColorPicker from '$lib/components/ColorPicker.svelte';
	import { permalink } from '$lib/notes/permalink';

	const handle = remembered()?.handle ?? '';
	let hue = $state(defaultHue(handle));
	let busy = $state(false);
	let error = $state<string | null>(null);

	const title = `Welcome, @${handle}!`;

	onMount(() => {
		getPrefs().then((p) => {
			if (p.hue !== null) location.replace('/');
		}, dropRejection('onboarded check; Continue still onboards'));
	});

	async function go() {
		busy = true;
		error = null;
		try {
			const welcome = await color.onboard(hue);
			location.replace(welcome ? permalink(welcome) : '/');
		} catch {
			busy = false;
			error = 'Could not reach the server. Try again.';
		}
	}
</script>

<AuthFrame>
	<div class="pick">
		<h1>Pick a color for your profile</h1>

		<ColorPicker {hue} onpick={(h: number) => (hue = h)} {handle} {title} />

		<button type="button" class="primary" disabled={busy} onclick={() => void go()}>
			Continue
		</button>
		{#if error}<p class="error" role="alert">{error}</p>{/if}
	</div>
</AuthFrame>

<style>
	.pick {
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}
	h1 {
		margin: 0;
		font: 500 calc(1.25rem * var(--ui-scale)) var(--sans);
	}
</style>
