<script lang="ts">
	import { onDestroy } from 'svelte';

	import { sessions } from '$lib/auth/account.svelte';
	import { AnswerField } from '$lib/keys/answer.svelte';
	import { cleanLabel } from '$lib/keys/encode';
	import { keys } from '$lib/keys/state.svelte';

	import Digits from '../Digits.svelte';
	import ErrorLine from '../ErrorLine.svelte';
	import Popup from '../Popup.svelte';

	let {
		session,
		opener,
		onclose
	}: {
		/** The public id of the ask's session. */
		session: string;
		opener: HTMLElement;
		onclose: () => void;
	} = $props();

	const ask = () => keys.asks.find((a) => a.session === session) ?? null;
	const field = new AnswerField(ask);

	// The title stays when the ask ends under the popup. A row of the devices part
	// opens the popup also for a browser that has no ask.
	const row = () => sessions.rows?.find((s) => s.id === session)?.label;
	const label = cleanLabel(ask()?.label ?? '') || row() || 'that device';

	let input = $state<HTMLInputElement | null>(null);
	let popup = $state<Popup | null>(null);

	onDestroy(() => field.close());

	$effect(() => {
		if (field.sent) popup?.shut();
	});

	function key(e: KeyboardEvent) {
		if (e.key === 'Enter' && !e.repeat) field.share();
	}
</script>

<Popup
	bind:this={popup}
	title={`Set up ${label}?`}
	width="340px"
	{opener}
	start={input}
	buttons={[
		{ label: 'Cancel' },
		{ label: 'Share key', go: true, disabled: !field.canShare, stays: true, press: field.share }
	]}
	{onclose}
>
	<p>Type the six-digit code from that device.</p>
	<Digits
		digits={field.digits}
		ontype={field.type}
		bind:field={input}
		label="six-digit code"
		bad={field.wrong}
		onkeydown={key}
	/>
	{#if field.line}<ErrorLine line={field.line} />{/if}
</Popup>

<style>
	p {
		margin: 0 0 var(--space-1);
	}
</style>
