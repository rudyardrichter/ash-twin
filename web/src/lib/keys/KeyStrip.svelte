<!-- Mount on every signed-in page, even with no strip to show; it starts the
     reads of the keys. -->
<script module lang="ts">
	import { SvelteSet } from 'svelte/reactivity';

	// In module scope so that a strip the person hid stays hidden until the next load.
	const hidden = new SvelteSet<string>();
</script>

<script lang="ts">
	import { onMount } from 'svelte';

	import { dropRejection, surfaceError } from '$lib/app/errors';
	import type { WithTarget } from '$lib/dom';

	import { cleanLabel } from './encode';
	import { keys, otherAsks } from './state.svelte';

	let {
		open,
		fixed = false
	}: {
		open: () => void;
		/** Set on the desktop page, which is a fixed box. The strip is drawn over it, and the
		    page insets its top by `--key-strip`. */
		fixed?: boolean;
	} = $props();

	interface Strip {
		line: string;
		button: string;
		warn: boolean;
		/** The session whose ask the strip shows. */
		asks?: string;
	}

	const strip = $derived.by((): Strip | null => {
		const NOT_SYNCING = "Private notes aren't syncing on this device.";
		if (!keys.offered) return null;
		if (keys.needsSetup) {
			return {
				line: "Encryption is on, but this device isn't set up yet.",
				button: 'Set it up',
				warn: false
			};
		}
		if (keys.problem?.kind === 'less') return { line: NOT_SYNCING, button: 'Details', warn: true };
		if (keys.problem?.kind === 'waits') return { line: NOT_SYNCING, button: 'Fix it', warn: true };
		const ask = keys.setUp ? otherAsks()[0] : undefined;
		if (ask) {
			return {
				line: `${cleanLabel(ask.label) || 'A device'} wants to be set up.`,
				button: 'Set it up',
				warn: false,
				asks: ask.session
			};
		}
		if (keys.problem?.kind === 'code') {
			return {
				line: 'Your recovery code has stopped working.',
				button: 'Make a new one',
				warn: true
			};
		}
		return null;
	});
	// A new ask of a device that the person hid stays hidden.
	const hides = (s: Strip) => (s.asks === undefined ? s.button : `ask ${s.asks}`);
	const shown = $derived(strip && !hidden.has(hides(strip)) ? strip : null);

	onMount(() => {
		const start = async () => {
			const sync = await import('./sync');
			sync.start();
			const asked = await (await sync.chain())?.db.get('ask');
			if (asked) await (await import('./ask')).resumeAsk();
		};
		void start().catch(dropRejection('the next load starts the reads'));
	});

	// Bound, so a line that wraps moves the page with it.
	let height = $state(0);

	$effect(() => {
		if (!fixed) return;
		const root = document.documentElement;
		root.style.setProperty('--key-strip', shown ? `${height}px` : '0px');
		return () => root.style.removeProperty('--key-strip');
	});

	type AskPopup = typeof import('$lib/components/settings/AskPopup.svelte').default;
	interface Answering {
		Popup: AskPopup;
		session: string;
		opener: HTMLElement;
	}
	let answering = $state.raw<Answering | null>(null);

	async function answer(session: string, opener: HTMLElement) {
		try {
			const Popup = (await import('$lib/components/settings/AskPopup.svelte')).default;
			answering = { Popup, session, opener };
		} catch (err) {
			surfaceError('The popup did not load.')(err);
		}
	}

	// "set up" in a row of the devices part requests the popup here, and has the focus.
	$effect(() => {
		const session = keys.answering;
		if (session === null) return;
		keys.answering = null;
		const focused = document.activeElement;
		void answer(session, focused instanceof HTMLElement ? focused : document.body);
	});

	function press(e: WithTarget<MouseEvent, HTMLButtonElement>) {
		if (shown?.asks !== undefined) return void answer(shown.asks, e.currentTarget);
		keys.showPart = 'private';
		open();
	}
</script>

{#if shown}
	<div class="strip" class:warn={shown.warn} class:fixed role="status" bind:offsetHeight={height}>
		{#if shown.warn}
			<svg viewBox="0 0 16 16" aria-hidden="true">
				<path d="M8 2.3 14.4 13.2H1.6ZM8 6.6v3.1M8 11.5v.1" />
			</svg>
		{/if}
		<span>{shown.line}</span>
		<button type="button" class="act" onclick={press}>{shown.button}</button>
		<button type="button" class="hide" aria-label="Hide" onclick={() => hidden.add(hides(shown))}>
			×
		</button>
	</div>
{/if}

{#if answering}
	<answering.Popup
		session={answering.session}
		opener={answering.opener}
		onclose={() => (answering = null)}
	/>
{/if}

<style>
	.strip {
		flex: none;
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: 9px 10px 9px 18px;
		padding-top: calc(9px + var(--safe-top, 0px));
		border-bottom: 1px solid var(--hairline);
		background: var(--ground);
		color: var(--ink);
		font: calc(13.5px * var(--ui-scale)) / 1.35 var(--sans);
	}
	.fixed {
		position: fixed;
		inset: 0 0 auto;
		z-index: var(--z-nav);
	}
	.warn {
		background: color-mix(in srgb, var(--brass) 14%, var(--ground));
	}
	span {
		flex: 1;
		min-width: 0;
	}
	svg {
		flex: none;
		width: 16px;
		height: 16px;
		fill: none;
		stroke: var(--brass);
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	button {
		flex: none;
		min-height: calc(28px * var(--box-scale));
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: none;
		color: var(--ink);
		font: var(--text-xs) var(--mono);
		cursor: pointer;
	}
	.act {
		padding: 0 calc(10px * var(--box-scale));
		border-color: var(--ink);
	}
	.hide {
		width: calc(28px * var(--box-scale));
		border-color: transparent;
		color: var(--muted);
		font-size: calc(15px * var(--ui-scale));
	}
	button:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: -2px;
	}
	@media (pointer: coarse) {
		button {
			min-height: var(--tap-target);
		}
		.act {
			padding: 0 12px;
		}
		.hide {
			width: var(--tap-target);
		}
	}
</style>
