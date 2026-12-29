<script module lang="ts">
	import type { Spot } from './spot';

	export interface Chosen {
		el: Element;
		spot: Spot;
		label: string;
		words: string | null;
	}
</script>

<script lang="ts">
	import { onMount } from 'svelte';

	import { sendReport, Unanswered } from '$lib/api/client';
	import { notice } from '$lib/app/notice.svelte';
	import { isEscChord } from '$lib/dom';
	import { notifyError, notifySuccess } from '$lib/haptics';

	import Btn from '$lib/components/Btn.svelte';

	import type { Context } from './context';
	import { clip } from './clip';
	import { recordError } from './errors';
	import { placeCard } from './place';
	import { reporting } from './reporting.svelte';

	let { chosen, details, onagain }: { chosen: Chosen; details: Context; onagain: () => void } =
		$props();

	const MESSAGE_MAX = 8000;

	let dialog: HTMLDialogElement;
	let field: HTMLTextAreaElement;
	let pos = $state.raw({ left: 0, top: 0, room: innerHeight });
	let gone = false;

	/** The part goes when the form ends the editor that drew it. */
	function place() {
		const [left, top, width, height] = chosen.spot.box;
		const at = chosen.el.isConnected
			? chosen.el.getBoundingClientRect()
			: { left, top, width, height };
		const card = { width: dialog.offsetWidth, height: dialog.offsetHeight };
		// A phone's keyboard makes only the visual viewport smaller.
		const { height: room, offsetTop } = visualViewport ?? { height: innerHeight, offsetTop: 0 };
		const spot = placeCard(at, card, { width: innerWidth, height: room });
		pos = { left: spot.left, top: spot.top + offsetTop, room };
	}

	onMount(() => {
		dialog.showModal();
		field.focus();
		place();
		const grown = new ResizeObserver(place);
		grown.observe(dialog);
		visualViewport?.addEventListener('resize', place);
		visualViewport?.addEventListener('scroll', place);
		return () => {
			gone = true;
			grown.disconnect();
			visualViewport?.removeEventListener('resize', place);
			visualViewport?.removeEventListener('scroll', place);
		};
	});

	let withWords = $state(false);
	let sending = $state(false);
	let failure = $state('');

	const report = $derived({
		...details,
		spot: chosen.spot,
		...(withWords && chosen.words ? { words: chosen.words } : {})
	});

	/** The user can close the form during the request, and start another report. */
	async function send(e: SubmitEvent) {
		e.preventDefault();
		const message = reporting.message;
		if (sending || !message.trim()) return;
		sending = true;
		failure = '';
		try {
			await sendReport(clip(message, MESSAGE_MAX), report);
			void notifySuccess();
			if (reporting.message === message) reporting.message = '';
			if (!gone) reporting.close();
			notice.flash('Report sent, thanks!');
		} catch (err) {
			void notifyError();
			recordError('the report was not sent', err);
			const why =
				err instanceof Unanswered
					? "The server didn't respond. Try again."
					: "That didn't send. Please try again in a few minutes.";
			if (gone) notice.flash(why);
			else failure = why;
		} finally {
			sending = false;
		}
	}

	function onkeydown(e: KeyboardEvent) {
		e.stopPropagation();
		if (!isEscChord(e)) return;
		e.preventDefault();
		reporting.close();
	}
</script>

<svelte:window onresize={place} />

<dialog
	bind:this={dialog}
	aria-label="report a problem"
	style:left="{pos.left}px"
	style:top="{pos.top}px"
	style:--room="{pos.room}px"
	{onkeydown}
	onclose={() => reporting.close()}
>
	<form onsubmit={send}>
		<h3>Report a problem</h3>
		<div class="about">
			<span class="label">{chosen.label}</span>
			<Btn quiet disabled={sending} onclick={onagain}>Change</Btn>
		</div>
		<label class="ask">
			What went wrong?
			<textarea
				rows="5"
				maxlength={MESSAGE_MAX}
				readonly={sending}
				bind:this={field}
				bind:value={reporting.message}></textarea>
		</label>
		{#if chosen.words}
			<label class="with">
				<input type="checkbox" disabled={sending} bind:checked={withWords} />
				<span>Include this text: <q>{chosen.words}</q></span>
			</label>
		{/if}
		<details>
			<summary>See the whole report</summary>
			<pre>{JSON.stringify(report, null, 2)}</pre>
		</details>
		<div class="end">
			<span class="failure" role="status">{failure}</span>
			<Btn quiet onclick={() => reporting.close()}>Cancel</Btn>
			<Btn go type="submit" disabled={sending || !reporting.message.trim()}>Send</Btn>
		</div>
	</form>
</dialog>

<style>
	h3 {
		margin: 0 0 var(--space-2);
		font: 600 calc(15px * var(--ui-scale)) var(--sans);
	}
	.end {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: var(--space-2);
		margin-top: var(--space-4);
	}
	dialog {
		position: fixed;
		box-sizing: border-box;
		margin: 0;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		background: var(--surface);
		color: var(--ink);
		box-shadow: 0 12px 40px var(--sheet-shadow);
		font: 400 calc(13.5px * var(--ui-scale)) / 1.5 var(--sans);
		width: min(400px, calc(100vw - 16px));
		max-width: none;
		max-height: calc(var(--room) - 16px);
		padding: var(--space-4);
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	dialog::backdrop {
		background: none;
	}
	.about {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-2);
	}
	.label {
		min-width: 0;
		overflow: hidden;
		color: var(--muted);
		font: 400 calc(12px * var(--ui-scale)) var(--mono);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.ask {
		display: block;
		margin-top: var(--space-2);
	}
	textarea {
		display: block;
		box-sizing: border-box;
		width: 100%;
		margin-top: var(--space-1);
		padding: var(--space-2);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--ground);
		color: var(--ink);
		font: 400 calc(14px * var(--ui-scale)) / 1.45 var(--sans);
		resize: vertical;
	}
	textarea:focus-visible {
		outline: 2px solid var(--electric);
		outline-offset: -1px;
	}
	.with {
		display: flex;
		align-items: baseline;
		gap: var(--space-2);
		margin-top: var(--space-3);
	}
	.with input {
		flex: none;
		accent-color: var(--ink);
	}
	q {
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	details {
		margin-top: var(--space-3);
	}
	summary {
		color: var(--muted);
		cursor: pointer;
	}
	summary:hover {
		color: var(--ink);
	}
	pre {
		max-height: 30vh;
		margin: var(--space-2) 0 0;
		padding: var(--space-2);
		overflow: auto;
		overscroll-behavior: contain;
		border-radius: var(--radius-sm);
		background: var(--well);
		font: 400 calc(11px * var(--ui-scale)) / 1.45 var(--mono);
		user-select: text;
	}
	.failure {
		flex: 1;
		color: var(--bad);
	}
</style>
