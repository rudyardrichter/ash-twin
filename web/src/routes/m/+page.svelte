<!-- Capture has no save step, and typing never waits on the network. -->
<script lang="ts">
	import { flushSync, onMount } from 'svelte';

	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { recordError } from '$lib/report/errors';
	import { surfaceError } from '$lib/app/errors';
	import { mobileEditorNow, type MobileEditorHandle } from '$lib/app/mobile-editor-chunk';
	import { notice } from '$lib/app/notice.svelte';
	import TakenLine from '$lib/components/TakenLine.svelte';
	import { clearKeyboard } from '$lib/mobile/keyboard';
	import { linkInk } from '$lib/notes/author';
	import { notes } from '$lib/notes/store.svelte';
	import {
		acquireDoc,
		commitTitle,
		spliceBody,
		writeTyping,
		type NoteDoc,
		type NoteDocHandle
	} from '$lib/notes/docs-chunk';
	import { markMinted, mintedAt, newNoteId } from '$lib/notes/minted';
	import { saves } from '$lib/notes/saves';
	import { givesWay, openHolder, TakenTitle } from '$lib/notes/taken.svelte';
	import { linkLine, type Taken } from '$lib/notes/title';
	import { takeFieldTitle, takeTitle } from '$lib/notes/title-field';
	import { adopt, holdUndelivered } from '$lib/notes/undelivered';
	import Crest from '$lib/nomai/Crest.svelte';

	type Surface = 'undecided' | 'editor' | 'textarea';

	/** localStorage key for the id of a capture whose teardown never ran (a
	    reload, an eviction, a kill). */
	const DRAFT = 'ashtwin:capture-draft';
	const TITLE_HINT = 'title';

	// The crest is seeded from the id, so it's made at mount, not at the first
	// keystroke.
	const resumed = localStorage.getItem(DRAFT);
	const id = resumed ?? newNoteId();

	let title = $state('');
	let body = $state('');
	let titleEl = $state<HTMLInputElement>();
	let ta = $state<HTMLTextAreaElement>();
	let surface = $state<Surface>(resumed ? 'textarea' : 'undecided');
	let editor: MobileEditorHandle | null = null;

	let handle: NoteDocHandle | null = null;
	// What this page last wrote, to the doc or to a save. A write is only
	// the change since then, so it keeps an edit the doc has and the field
	// never showed.
	let written: string | null = null;
	let taken = $state.raw<TakenTitle | null>(null);
	let deleted = false;

	/** Not called before the first content, so an abandoned visit mints nothing. */
	function open() {
		// On every call, because a refresh can forget the id as an empty mint
		// between keystrokes, and an id that isn't minted is never created.
		markMinted(id);
		if (handle) return;
		localStorage.setItem(DRAFT, id);
		handle = acquireDoc(id);
		taken = new TakenTitle(id, handle);
		void handle.whenReady.then(join);
	}

	function openHeld(holder: Taken) {
		const synced = taken?.synced ?? false;
		void openHolder(holder, id).then(async (page) => {
			if (body.trim() === '' && givesWay(id, holder, page, synced)) {
				deleted = true;
				await notes.delete(id).catch(surfaceError("couldn't delete the capture"));
			}
			void goto(resolve('/m/n/[id]', { id: page.id }));
		}, surfaceError("couldn't open the page"));
	}

	function linkHeld(holder: Taken) {
		const link = linkLine(body, holder.title);
		title = '';
		typeTitle();
		commit();
		if (surface === 'editor' && editor) editor.append(link);
		else {
			body += link;
			push();
		}
	}

	function chooseTitle() {
		titleEl?.focus();
		titleEl?.select();
	}

	/** `open()` and the teardown can both call this for one doc, and a second
	    call would add the draft twice. The body keeps both the doc's text and
	    what was typed before the doc loaded, since either can be the only
	    copy. */
	function join(live: NoteDoc) {
		if (written !== null) return;
		// The doc lacks a pending save's edit until the queue applies it.
		const saved = live.writable ? undefined : saves.records().findLast((r) => r.save.note === id);
		const draft = saved?.save.body ?? live.content.toString();
		written = draft;
		const held = live.meta.get('typing') ?? live.meta.get('title');
		if (draft !== '') body = body === '' ? draft : `${draft}\n${body}`;
		// A stored title can have characters that `takeTitle` drops, and the
		// write below then makes the doc match the field.
		if (title === '' && typeof held === 'string') title = takeTitle(held);
		// A draft id with an empty doc means iOS evicted the IndexedDB copy.
		if (title.trim() === '' && body.trim() === '') return;
		push();
		if (title !== (held ?? '')) writeTyping(id, title);
		adopt(id, live);
	}

	/** After a reload, IndexedDB can lack keystrokes that the server has. The
	    body takes them at the first sync, unless the person is in the field. */
	function resume() {
		open();
		void handle?.whenReady.then((live) =>
			live.whenSynced.then(() => {
				const inDoc = live.writable && body === written;
				const idle = document.activeElement !== ta;
				if (handle && inDoc && idle) body = written = live.content.toString();
			})
		);
	}

	/** Called on every keystroke. A debounce would leave typing only in the
	    field, where a kill loses it. */
	function push() {
		// A character typed and then deleted must not mint the id.
		if (!handle && title.trim() === '' && body.trim() === '') return;
		open();
		if (written === null || body === written) return;
		const from = written;
		written = body;
		if (!spliceBody(id, body, from)) saves.set(id, from, body, true);
	}

	function typeTitle() {
		push();
		if (written !== null) writeTyping(id, title);
	}

	function commit() {
		if (written !== null) commitTitle(id);
	}

	/** Decided once, at the first gesture into the body, because a later swap
	    would destroy a focused surface with text `body` lacks (an IME composition
	    doesn't fire an `input` until it commits). A resumed draft keeps the
	    textarea, since the editor doesn't read the `body` that `join` writes. */
	function decide() {
		if (surface === 'undecided') surface = mobileEditorNow() ? 'editor' : 'textarea';
	}

	function toBody() {
		decide();
		flushSync();
		if (surface === 'editor') editor?.focus();
		else ta?.focus();
	}

	function bodyDown(e: PointerEvent) {
		decide();
		if (surface === 'textarea') return;
		// keeps focus off the textarea, so only the editor raises the keyboard,
		// inside this gesture
		e.preventDefault();
		toBody();
	}

	/** Capture must always have a field to type into, so a mount that throws
	    falls back to the textarea. */
	function mountEditor(node: HTMLElement) {
		const warm = mobileEditorNow();
		try {
			if (!warm) throw new Error('the editor chunk went away after decide()');
			editor = warm.mountMobileEditor(node, {
				completions: { notes: () => notes.all, self: id },
				ink: linkInk,
				// Minted before the paste writes its item, so the paste's `has` check
				// reports the note as plain.
				paste: {
					note: () => {
						open();
						return id;
					}
				},
				onInput: (text) => {
					body = text;
					push();
				}
			});
		} catch (err) {
			recordError('capture editor failed to mount', err);
			surface = 'textarea';
			return;
		}
		// Otherwise the keyboard covers the caret. CodeMirror remeasures the
		// shrunken mount, but only scrolls on its own transactions.
		const reveal = () => editor?.reveal();
		window.visualViewport?.addEventListener('resize', reveal);
		return {
			destroy: () => {
				window.visualViewport?.removeEventListener('resize', reveal);
				editor?.destroy();
				editor = null;
			}
		};
	}

	onMount(() => {
		notice.clear();
		titleEl?.focus();
		if (resumed) resume();
		window.addEventListener('pagehide', commit);
		return () => {
			window.removeEventListener('pagehide', commit);
			// `holdUndelivered` keeps the doc open until the server confirms the
			// note, because the doc's socket is what delivers it.
			const held = handle;
			if (!held) return;
			taken?.destroy();
			const finish = () => {
				// a deleted note's doc must not take a write, or its socket creates it again
				if (!deleted) commit();
				handle = null;
				localStorage.removeItem(DRAFT);
				void holdUndelivered();
				held.release();
			};
			// Before the doc loads, the fields are the only copy of what was
			// typed, so join before releasing.
			if (written !== null) finish();
			else
				void held.whenReady.then((live) => {
					join(live);
					finish();
				});
		};
	});
</script>

<div class="capture" use:clearKeyboard={'marginBottom'}>
	<div class="crest-band">
		<!-- An <input> can't size itself to its value, so a hidden copy of the
		     title, or of the placeholder, sizes the crest's fade. -->
		<Crest seed={id} {title} {body} created={mintedAt(id)}>
			{#snippet sizer()}<span class="title-sizer">{title || TITLE_HINT}</span>{/snippet}
		</Crest>
		<!-- On the first navigation SvelteKit's reset_focus() moves focus to <body>
		     unless an element has `autofocus`, undoing the onMount focus(). -->
		<!-- svelte-ignore a11y_autofocus -->
		<input
			class="title"
			placeholder={TITLE_HINT}
			bind:this={titleEl}
			bind:value={() => title, (typed) => (title = takeFieldTitle(titleEl, typed))}
			enterkeyhint="next"
			autocorrect="off"
			autocapitalize="off"
			spellcheck="false"
			autocomplete="off"
			autofocus
			oninput={typeTitle}
			onblur={commit}
			onkeydown={(e) => {
				if (e.key === 'Enter') {
					e.preventDefault();
					toBody();
				}
			}}
		/>
	</div>
	{#if taken?.holder}
		{@const holder = taken.holder}
		<TakenLine
			{holder}
			stacked
			canLink={body.trim() !== ''}
			onopen={() => openHeld(holder)}
			onlink={() => linkHeld(holder)}
			onchoose={chooseTitle}
		/>
	{/if}
	{#if surface === 'editor'}
		<div class="body" use:mountEditor></div>
	{:else}
		<textarea
			bind:this={ta}
			bind:value={body}
			placeholder="write…"
			autocorrect="off"
			autocapitalize="sentences"
			spellcheck="false"
			oninput={push}
			onpointerdown={bodyDown}></textarea>
	{/if}
</div>

<style>
	.capture {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		padding: calc(var(--space-3) + var(--safe-top)) var(--space-4) var(--space-3);
	}
	.crest-band {
		--teg-fade-lead: var(--space-4);
		position: relative;
		overflow: hidden;
		flex: none;
		margin: 0 calc(-1 * var(--space-4));
		padding: var(--space-2) var(--space-4);
		border-bottom: 1px solid var(--hairline);
	}
	.title,
	textarea {
		width: 100%;
		border: none;
		background: none;
		color: var(--ink);
		font-family: var(--serif);
		outline: none;
	}
	/* the sizer must render the same glyphs at the same metrics as the input, or the
	   plateau stops somewhere other than the last letter. The 16px floor repeats
	   base.css's, which this rule overrides; iOS zooms a focused control under 16px. */
	.title,
	.title-sizer {
		font-family: var(--serif-t);
		font-size: max(16px, calc(1.125rem * var(--title-scale)));
		font-weight: 600;
		padding: var(--space-2) 0;
	}
	.title {
		position: relative;
		z-index: 2;
	}
	/* the mount sizes its view to the wrapper, so an unsized wrapper renders a
	   zero-height editor */
	textarea,
	.body {
		flex: 1;
		min-height: 0;
	}
	textarea {
		resize: none;
		font-size: var(--editor-size-m);
		line-height: 1.6;
		padding: var(--space-2) 0;
	}
	.body {
		overflow: hidden;
	}
	.body :global(.cm-scroller) {
		font-family: var(--serif);
		font-size: var(--editor-size-m);
		line-height: 1.6;
	}
	.body :global(.cm-content) {
		padding: var(--space-2) 0;
		caret-color: var(--ink);
	}
	.body :global(.cm-placeholder) {
		color: var(--muted);
		opacity: 0.7;
	}
	.title::placeholder,
	textarea::placeholder {
		color: var(--muted);
		opacity: 0.7;
	}
</style>
