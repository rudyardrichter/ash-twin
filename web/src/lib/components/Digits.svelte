<script lang="ts">
	import type { WithTarget } from '$lib/dom';

	let {
		digits,
		ontype,
		field = $bindable(null),
		label,
		bad = false,
		disabled = false,
		onkeydown
	}: {
		digits: string;
		ontype: (digits: string) => void;
		field?: HTMLInputElement | null;
		label: string;
		bad?: boolean;
		disabled?: boolean;
		onkeydown?: (e: KeyboardEvent) => void;
	} = $props();

	const only = (typed: string) => typed.replace(/\D/g, '');
	const grouped = (d: string) => (d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d);

	function typed(e: WithTarget<Event, HTMLInputElement>) {
		const el = e.currentTarget;
		const before = only(el.value.slice(0, el.selectionStart ?? el.value.length)).length;
		const kept = only(el.value).slice(0, 6);
		el.value = grouped(kept);
		// The caret stays behind the digit that it was behind.
		const at = Math.min(before, kept.length);
		const caret = at > 3 ? at + 1 : at;
		el.setSelectionRange(caret, caret);
		ontype(kept);
	}
</script>

<input
	bind:this={field}
	class:bad
	type="text"
	inputmode="numeric"
	autocomplete="off"
	spellcheck="false"
	aria-label={label}
	value={grouped(digits)}
	oninput={typed}
	{onkeydown}
	{disabled}
/>

<style>
	input {
		box-sizing: border-box;
		width: 100%;
		height: 40px;
		margin-top: 10px;
		padding: 0 12px;
		border: 1.5px solid var(--ink);
		border-radius: var(--radius-sm);
		background: none;
		color: var(--ink);
		font-family: var(--mono);
		font-size: max(16px, calc(17px * var(--ui-scale)));
		letter-spacing: 0.12em;
		text-align: center;
	}
	.bad {
		border-color: var(--bad);
	}
	input:disabled {
		border-color: var(--hairline);
		color: var(--muted);
	}
	input:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: 1px;
	}
	@media (pointer: coarse) {
		input {
			height: var(--tap-target);
		}
	}
</style>
