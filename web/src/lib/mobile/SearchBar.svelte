<!-- Not type="search", which shows WebKit's blue cancel button. iOS draws its
     prev/next/done bar over a contenteditable too. -->
<script lang="ts">
	import { afterNavigate } from '$app/navigation';

	import { isEscChord } from '$lib/dom';
	import { clearKeyboard } from '$lib/mobile/keyboard';
	import { search } from '$lib/mobile/search.svelte';

	import TagChips from '$lib/mobile/TagChips.svelte';

	afterNavigate(({ to }) => {
		if (search.open && to?.url.pathname !== '/m/notes') search.hide();
	});

	/** Runs in the rail tap's `flushSync`, so the focus is inside the tap's
	    user activation. */
	function focusNow(node: HTMLInputElement) {
		node.focus();
	}

	let input = $state<HTMLInputElement>();

	/** A caret move with no typing (a tap, an arrow key) only fires
	    `selectionchange`; the input's `selectionchange` is too new to rely on. */
	$effect(() => {
		const el = input;
		if (!el) return;
		const read = () => (search.caret = el.selectionStart ?? 0);
		document.addEventListener('selectionchange', read);
		return () => document.removeEventListener('selectionchange', read);
	});

	/** Setting an input's value moves its caret to the end. */
	$effect(() => {
		const at = search.pending;
		if (at === null || !input) return;
		input.setSelectionRange(at, at);
		search.pending = null;
	});
</script>

{#if search.open}
	<div class="bar" use:clearKeyboard={'transform'}>
		<TagChips />
		<div class="row">
			<!-- `Tag:` isn't an operator, and iOS capitalizes a bare input. The
			     input event sets the caret, so the rail narrows on the keystroke
			     that typed the term. -->
			<input
				bind:this={input}
				bind:value={search.q}
				oninput={(e) => (search.caret = e.currentTarget.selectionStart ?? 0)}
				use:focusNow
				placeholder="search"
				enterkeyhint="search"
				autocomplete="off"
				autocapitalize="none"
				autocorrect="off"
				spellcheck="false"
				onkeydown={(e) => {
					// Enter keeps the results and puts the keyboard away.
					if (e.key === 'Enter') e.currentTarget.blur();
					if (isEscChord(e)) search.hide();
				}}
			/>
			<button type="button" class="close" aria-label="close search" onclick={() => search.hide()}>
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="1.7"
					stroke-linecap="round"
				>
					<line x1="6" y1="6" x2="18" y2="18" />
					<line x1="18" y1="6" x2="6" y2="18" />
				</svg>
			</button>
		</div>
	</div>
{/if}

<style>
	/* The safe area must be a margin, not padding; clearKeyboard measures the
	   border box, and padding would leave a gap above the keys. The shadow
	   fills the margin. */
	.bar {
		position: relative;
		z-index: var(--z-nav);
		flex: none;
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		background: var(--surface);
		border-top: 1px solid var(--hairline);
		padding: var(--space-2) var(--space-3);
		margin-bottom: var(--safe-foot, var(--safe-bottom));
		box-shadow: 0 var(--safe-foot, var(--safe-bottom)) 0 var(--surface);
	}
	.row {
		display: flex;
		align-items: center;
		gap: var(--space-2);
	}
	input {
		flex: 1;
		min-width: 0;
		min-height: var(--tap-target);
		padding: 0 var(--space-3);
		background: var(--ground);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		color: var(--ink);
		font-family: var(--sans);
		outline: none;
	}
	input::placeholder {
		color: var(--muted);
		opacity: 0.7;
	}
	.close {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: center;
		min-width: var(--tap-target);
		border: 0;
		background: none;
		padding: 0;
		color: var(--muted);
		cursor: pointer;
	}
	.close svg {
		width: 22px;
		height: 22px;
	}
	.close:active {
		background: var(--cursorbg);
	}
</style>
