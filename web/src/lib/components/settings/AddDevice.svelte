<script lang="ts">
	import { onMount } from 'svelte';
	import { encode } from 'uqr';

	import { dropRejection } from '$lib/app/errors';
	import type { InviteLink } from '$lib/auth/apert';
	import { isEscChord } from '$lib/dom';
	import type { AnswerField } from '$lib/keys/answer.svelte';
	import { ENCRYPTION, keys, otherAsks } from '$lib/keys/state.svelte';

	import Btn from '../Btn.svelte';
	import Digits from '../Digits.svelte';
	import Part from './Part.svelte';

	let { link, ondone }: { link: InviteLink; ondone: () => void } = $props();
	const url = $derived(link.url);

	/** A device that is set up gives the new device its key in a third step. */
	const third = $derived(ENCRYPTION && keys.setUp);
	let field = $state.raw<AnswerField | null>(null);

	onMount(() => {
		if (!third) return;
		let closed = false;
		const load = async () => {
			const [{ AnswerField }, { readAsks }] = await Promise.all([
				import('$lib/keys/answer.svelte'),
				import('$lib/keys/ask')
			]);
			await readAsks();
			if (closed) return;
			// An ask from before the frame opened isn't the new device's.
			const before = new Set(keys.asks.map((a) => a.id));
			field = new AnswerField(() => otherAsks().findLast((a) => !before.has(a.id)) ?? null);
		};
		void load().catch(dropRejection('the popup of the strip answers the ask'));
		return () => {
			closed = true;
			field?.close();
		};
	});

	const sent = $derived(field?.sent ?? false);

	/** A device clock that is far ahead must not close the frame as it opens. */
	const MIN_OPEN_MS = 60_000;
	/** A `setTimeout` timer with a longer delay fires at once. */
	const MAX_DELAY_MS = 2 ** 31 - 1;

	let expired = $state(false);

	$effect(() => {
		const left = link.expiresAt - Date.now();
		const delay = Math.min(MAX_DELAY_MS, Math.max(MIN_OPEN_MS, left));
		const timer = setTimeout(() => (expired = true), delay);
		return () => clearTimeout(timer);
	});

	// The new device can show its digits when the link is about to expire.
	$effect(() => {
		if (expired && !field?.answers) ondone();
	});

	// A scanner requires a quiet zone of white around the code.
	const qr = $derived(encode(url, { border: 4 }));

	const shown = $derived.by(() => {
		const [page = '', secret = ''] = url.replace(/^\w+:\/\//, '').split('#');
		return `${page}#${secret.slice(0, 4)}…${secret.slice(-4)}`;
	});

	let status = $state('');

	async function copy() {
		try {
			await navigator.clipboard.writeText(url);
			status = 'Link copied.';
		} catch {
			status = "This page can't reach the clipboard.";
		}
	}

	function fieldKey(e: KeyboardEvent) {
		if (isEscChord(e)) {
			// Settings closes on Esc from any field.
			e.stopPropagation();
			e.preventDefault();
			ondone();
		} else if (e.key === 'Enter' && !e.repeat) field?.share();
	}
</script>

<Part title="Add another device" failed={null}>
	<div class="frame">
		{#if !sent}
			<svg
				class="qr"
				viewBox="0 0 {qr.size} {qr.size}"
				shape-rendering="crispEdges"
				role="img"
				aria-label="QR code of the link"
			>
				{#each qr.data as row, y (y)}
					{#each row as dark, x (x)}
						{#if dark}<rect {x} {y} width="1" height="1" />{/if}
					{/each}
				{/each}
			</svg>
			<p class="url" title={url}>{shown}</p>
			<ol class="steps">
				<li>Scan this code or open the link on your other device.</li>
				<li>On the new device, create a passkey.</li>
				{#if third}<li>Type the six-digit code from your other device here.</li>{/if}
			</ol>
			{#if third}
				<Digits
					digits={field?.digits ?? ''}
					ontype={(typed: string) => field?.type(typed)}
					label="six-digit code"
					bad={field?.wrong}
					disabled={!field}
					onkeydown={fieldKey}
				/>
			{/if}
		{/if}
		<p class="status" role="status">{sent ? 'Sent!' : (field?.line ?? status)}</p>
		<div class="btns">
			{#if sent}
				<Btn go onclick={ondone}>Done</Btn>
			{:else}
				{#if third}<Btn go disabled={!field?.canShare} onclick={field?.share}>Share key</Btn>{/if}
				<Btn onclick={copy}>Copy link</Btn>
				<Btn quiet onclick={ondone}>Done</Btn>
			{/if}
		</div>
	</div>
</Part>

<style>
	.frame {
		padding: 0 var(--space-4) var(--space-2);
	}
	/* These colors shouldn't follow the theme, because a scanner reads dark on white. */
	.qr {
		display: block;
		width: 148px;
		height: 148px;
		margin: var(--space-3) auto var(--space-2);
		border-radius: var(--radius-sm);
		background: #fff;
		fill: #1c1b18;
	}
	.url {
		margin: 0;
		font: calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
		text-align: center;
		word-break: break-all;
	}
	.steps {
		list-style: decimal;
		margin: calc(10px * var(--box-scale)) 0 0;
		padding-left: 20px;
		font: calc(13.5px * var(--ui-scale)) / 1.5 var(--sans);
		color: var(--ink);
	}
	.steps li {
		margin-bottom: var(--space-1);
		padding-left: 2px;
	}
	.status {
		margin: var(--space-2) 0 0;
		font: calc(12.5px * var(--ui-scale)) / 1.45 var(--sans);
		color: var(--ink);
	}
	.status:empty {
		margin: 0;
	}
	.btns {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-2);
	}
</style>
