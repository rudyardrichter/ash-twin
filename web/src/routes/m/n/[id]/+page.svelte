<!-- Tapping a block opens the editor at that block, and dismissing the
     keyboard returns to reading. -->
<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { flushSync, onMount, tick } from 'svelte';

	import { recordError } from '$lib/report/errors';
	import { collabTargetOf, type CollabTarget } from '$lib/app/editor-chunk';
	import { messageOf, surfaceError } from '$lib/app/errors';
	import { keepChars, type WithTarget } from '$lib/dom';
	import { clearKeyboard } from '$lib/mobile/keyboard';
	import { shell } from '$lib/mobile/shell.svelte';
	import { selectionSampler } from '$lib/mobile/tap-selection';
	import {
		loadMobileEditor,
		mobileEditorNow,
		type MobileEditorHandle,
		type MobileEditorOpts
	} from '$lib/app/mobile-editor-chunk';
	import { tapLight } from '$lib/haptics';
	import { authorOf, linkInk, pageInk } from '$lib/notes/author';
	import { copyNote, type CopyAs } from '$lib/notes/copy';
	import {
		acquireDoc,
		commitTitle,
		linkInstead,
		spliceBody,
		writeTyping,
		type NoteDocHandle
	} from '$lib/notes/docs-chunk';
	import { leadOf, tapPos, toggleCheckbox } from '$lib/notes/edit';
	import { mintedAt } from '$lib/notes/minted';
	import type { ReaderView } from '$lib/notes/reader-presence';
	import { saves } from '$lib/notes/saves';
	import { notes } from '$lib/notes/store.svelte';
	import { normalizeTag, tagCounts, tagSuggestions, typedTag } from '$lib/notes/tags';
	import { emptyDraft, givesWay, openHolder, TakenTitle } from '$lib/notes/taken.svelte';
	import { fieldTitle, type Taken } from '$lib/notes/title';
	import { takeFieldTitle } from '$lib/notes/title-field';
	import { Together } from '$lib/notes/together.svelte';

	import BottomSheet from '$lib/components/BottomSheet.svelte';
	import Dateline from '$lib/components/Dateline.svelte';
	import HereNow from '$lib/components/HereNow.svelte';
	import LoadError from '$lib/components/LoadError.svelte';
	import MetaCard from '$lib/components/MetaCard.svelte';
	import Readers from '$lib/components/Readers.svelte';
	import ReadersMark from '$lib/components/ReadersMark.svelte';
	import TakenLine from '$lib/components/TakenLine.svelte';
	import Crest from '$lib/nomai/Crest.svelte';

	import Md, { chrome } from '$lib/mobile/Md.svelte';

	const DEBOUNCE = 700;

	const note = $derived(notes.byId(page.params.id ?? ''));
	// Effects must key on this, not on `note`, because patchLocal replaces the
	// note object on every doc flush, and an effect keyed on the object would
	// tear the editor down mid-typing.
	const noteId = $derived(note?.id);
	const backlinks = $derived(note ? notes.backlinksOf(note) : []);
	const stubBacklinks = $derived(note ? notes.stubsTo(note) : []);
	/** The note whose card is open, so a card never outlives its page. */
	let metaFor = $state<string | null>(null);

	// Another client's edits reach the read view through the doc's store
	// observer, and an edit session binds to the doc once it's writable.
	let liveDoc: NoteDocHandle | null = null;
	let together = $state.raw<Together | null>(null);
	let taken = $state.raw<TakenTitle | null>(null);
	$effect(() => {
		const id = noteId;
		if (!id) return;
		const handle = acquireDoc(id);
		liveDoc = handle;
		const t = (together = new Together(handle, readerView));
		const held = (taken = new TakenTitle(id, handle));
		return () => {
			held.destroy();
			taken = null;
			if (notes.byId(id)) commitRetitle(id);
			// The editor must close before release(), which can destroy the doc it's
			// bound to. On an id change this cleanup runs before the other effects.
			closeEditor();
			session = null;
			t.destroy();
			together = null;
			liveDoc = null;
			handle.release();
		};
	});

	/** Null while editing. */
	function readerView(): ReaderView | null {
		const host = scroller?.querySelector<HTMLElement>('.md');
		if (!scroller || !host || !note) return null;
		const blocks = [...host.querySelectorAll<HTMLElement>('[data-line]')].map((el) => {
			const line = Number(el.dataset.line);
			return { el, line, lend: el.dataset.lend ? Number(el.dataset.lend) : line };
		});
		return { host, scroller, body: note.body, blocks, chrome, open: null };
	}

	$effect(() => {
		void [scroller, note?.body];
		together?.refresh();
	});

	let editing = $state(false);
	// Set at the tap; null leaves the editor unbound, writing to the save queue.
	// Raw, because a live CRDT must not be read through a reactive proxy.
	let session = $state.raw<CollabTarget | null>(null);
	let textarea = $state(false);
	let draft = $state('');
	let error = $state<string | null>(null);
	let ta = $state<HTMLTextAreaElement>();

	/** Outside the action's closure, so the doc effect's cleanup can close it
	    before the release. */
	let editor: MobileEditorHandle | null = null;

	function closeEditor() {
		editor?.destroy();
		editor = null;
	}

	let based = '';
	let timer: ReturnType<typeof setTimeout> | undefined;

	let readScroll = 0;
	let anchorPos = 0;

	let apart = false;
	/** The textarea's newlines above a new paragraph, saved only once text follows them. */
	let lead = '';

	function edit(atLine?: number | 'end', prefix?: string, lend?: number, justify?: boolean) {
		if (!note) return;
		readScroll = scroller?.scrollTop ?? 0;
		session = collabSession();
		apart = atLine === 'end';
		// the anchor is an offset into the editor's text, and the Y doc can
		// differ from the store body
		const text = session ? session.text.toString() : note.body;
		anchorPos =
			atLine === 'end'
				? text.length
				: atLine !== undefined
					? tapPos(text, atLine, prefix?.length ?? 0, lend, justify)
					: 0;
		based = text;
		textarea = false;
		editing = true;
		// iOS raises the keyboard only for a focus inside the tap's user
		// activation, and a settled promise's .then is already outside it.
		flushSync();
	}

	function fallbackToTextarea() {
		if (!note) return;
		lead = apart ? leadOf(note.body) : '';
		based = note.body;
		draft = note.body + lead;
		session = null;
		textarea = true;
		editing = true;
		flushSync();
		ta?.focus();
		// focus puts the caret at 0, and a tap at the end would then type at the
		// start
		const pos = Math.min(anchorPos + lead.length, draft.length);
		ta?.setSelectionRange(pos, pos);
	}

	function collabSession(): CollabTarget | null {
		const target = collabTargetOf(liveDoc?.live);
		if (!target) return null;
		error = null;
		return target;
	}

	/** The doc's text can be newer than the row's seq. */
	function docReady(): boolean {
		return liveDoc?.live?.ready ?? false;
	}

	/** Mounts synchronously when the chunk is warm, so the focus is inside the
	    tap gesture. Editing must never block on the chunk, so if it can't load
	    the textarea opens. */
	function initEditor(node: HTMLElement) {
		const collab = session;
		let gone = false;
		const opts: MobileEditorOpts = {
			anchor: anchorPos,
			apart,
			completions: { notes: () => notes.all, self: page.params.id ?? '' },
			ink: linkInk,
			paste: { note: () => page.params.id ?? '' },
			...(collab ? { collab } : { doc: based, onInput: write })
		};
		const warm = mobileEditorNow();
		if (warm) {
			editor = warm.mountMobileEditor(node, opts);
			editor.focus();
		} else {
			loadMobileEditor()
				.then(({ mountMobileEditor }) => {
					// the session can end while the chunk loads, and binding then
					// would attach to a released doc
					if (gone || session !== collab) return;
					editor = mountMobileEditor(node, opts);
					editor.focus();
				})
				.catch((err: unknown) => {
					recordError('mobile editor failed to load', err);
					if (!gone) fallbackToTextarea();
				});
		}
		// Dismissing the keyboard is "done"; there's no button. Removing the
		// focused node fires focusout inside the render commit, where mutating
		// state throws, so the check waits a microtask, when `gone` is set.
		const onFocusOut = () => {
			queueMicrotask(() => {
				if (!gone && editing) void done();
			});
		};
		node.addEventListener('focusout', onFocusOut);
		// The covered height is 0 under Android's resizes-content, so this uses
		// the visual viewport's height. Only a drop seen here arms the exit, since
		// a session can open while the last keyboard is still closing.
		const vv = window.visualViewport;
		let ceil = vv?.height ?? 0;
		let prev = ceil;
		let armed = false;
		const onResize = () => {
			if (!vv) return;
			const h = vv.height;
			ceil = Math.max(ceil, h);
			if (h < ceil - 100) armed = true;
			if (h < prev) editor?.reveal();
			else if (armed && h > ceil - 50 && !gone) void done();
			prev = h;
		};
		vv?.addEventListener('resize', onResize);
		return {
			destroy: () => {
				gone = true;
				node.removeEventListener('focusout', onFocusOut);
				vv?.removeEventListener('resize', onResize);
				closeEditor();
			}
		};
	}

	function schedule() {
		write(lead && draft.endsWith(lead) ? draft.slice(0, -lead.length) : draft);
	}

	/** Each keystroke is stored at once, so a reload keeps it. */
	function write(body: string) {
		if (!note || body === based) return;
		notes.patchLocal(note.id, body, 'edit');
		saves.set(note.id, based, body, docReady());
		based = body;
		clearTimeout(timer);
		timer = setTimeout(kick, DEBOUNCE);
	}

	function kick() {
		void saves.drain();
	}

	function flush() {
		clearTimeout(timer);
		kick();
	}

	function done() {
		if (session) {
			// The editor writes to the doc, so there's nothing to save. The doc
			// observer's flush is coalesced, and the read view must not show the
			// pre-session body for a frame.
			if (note) notes.patchLocal(note.id, session.text.toString(), 'edit');
			session = null;
			editing = false;
			restoreScroll();
			return;
		}
		// The draft is stored, and the queue retries it on its own.
		flush();
		editing = false;
		restoreScroll();
	}

	// the branch swap recreates the scroller; wait for it to exist again
	function restoreScroll() {
		void tick().then(() => scroller?.scrollTo(0, readScroll));
	}

	$effect(() => {
		shell.editing = editing;
		return () => {
			shell.editing = false;
		};
	});

	const tappable = $derived(note ? note.body.split('\n').some((l) => l.trim()) : false);

	// Navigating to another note reuses this component, so the scroll position
	// and an open editor would stay for the new note.
	let scroller = $state<HTMLDivElement>();
	let lastId = '';
	$effect(() => {
		const id = noteId ?? '';
		if (id !== lastId) {
			lastId = id;
			flush();
			editing = false;
			session = null;
			textarea = false;
			draft = '';
			error = null;
			scroller?.scrollTo(0, 0);
		}
	});

	function onVisibility() {
		if (document.visibilityState === 'hidden') flush();
	}

	onMount(() => {
		// An edit must never depend on the debounce timer alone.
		document.addEventListener('visibilitychange', onVisibility);
		window.addEventListener('pagehide', flush);
		const leave = () => commitRetitle(noteId);
		window.addEventListener('pagehide', leave);
		window.addEventListener('blur', flush);
		return () => {
			document.removeEventListener('visibilitychange', onVisibility);
			window.removeEventListener('pagehide', flush);
			window.removeEventListener('pagehide', leave);
			window.removeEventListener('blur', flush);
			flush();
		};
	});

	const sel = selectionSampler();

	function tapBelow(e: MouseEvent) {
		if (!note || sel.active) return;
		const t = e.target;
		if (!(t instanceof HTMLElement) || (t !== scroller && t.tagName !== 'ARTICLE')) return;
		const md = scroller?.querySelector('.md');
		if (!md || e.clientY <= md.getBoundingClientRect().bottom) return;
		edit('end');
	}

	function open(title: string) {
		const target = notes.byTitle(title);
		if (target) return void goto(resolve('/m/n/[id]', { id: target.id }));
		const from = noteId;
		if (!from) return;
		void notes.discover(title, from).then((found) => {
			if (found && noteId === from) void goto(resolve('/m/n/[id]', { id: found.id }));
		});
	}

	function toggleTodo(line: number) {
		if (!note) return;
		const old = note.body;
		const next = toggleCheckbox(old, line);
		if (next === old) return;
		void tapLight();
		notes.patchLocal(note.id, next, 'edit');
		if (spliceBody(note.id, next, old)) return;
		saves.set(note.id, old, next, docReady());
		kick();
	}

	let menuSheet = $state(false);
	let delArmed = $state(false);
	/** The store drops the note before the navigation finishes, and this keeps
	    "note not found" off the screen in between. */
	let deleting = $state(false);
	$effect(() => {
		if (!menuSheet) delArmed = false;
	});

	/** A long-press that selects the title must not also open the sheet. The
	    platform collapses the selection before the click, so only `sel`,
	    sampled at pointerdown on the scroller, shows it. */
	function titleTap() {
		if (sel.active) return;
		if (note?.titled !== false) {
			menuSheet = true;
			return;
		}
		rename();
		offer = true;
	}

	let retitle = $state<string | null>(null);
	let retitleEl = $state<HTMLInputElement>();
	/** A draft's label left untouched in the field must not be committed as its
	    title. */
	let touched = false;
	/** Opened from a draft's heading, so the note's actions show under the field. */
	let offer = $state(false);

	function rename(held?: string) {
		if (!note) return;
		menuSheet = false;
		// A title the field couldn't commit left the field open, with its text.
		if (retitleEl) {
			retitleEl.focus();
			retitleEl.select();
			return;
		}
		retitle = held ?? fieldTitle(note);
		selectAll = held !== undefined;
		touched = false;
		offer = false;
	}
	let selectAll = false;

	function typeRetitle(typed: string) {
		retitle = takeFieldTitle(retitleEl, typed);
		touched = true;
		taken?.typed();
		if (noteId) writeTyping(noteId, retitle);
	}

	function openHeld(holder: Taken) {
		const id = noteId;
		if (!id) return;
		const synced = taken?.synced ?? false;
		void openHolder(holder, id).then(async (page) => {
			const n = notes.byId(id);
			if (n && emptyDraft(n) && givesWay(n.id, holder, page, synced))
				await notes.delete(n.id).catch(surfaceError("couldn't delete note"));
			void goto(resolve('/m/n/[id]', { id: page.id }));
		}, surfaceError("couldn't open the page"));
	}

	/** A titled row keeps its title; a draft stays a draft. */
	function linkHeld(holder: Taken) {
		if (!note) return;
		const own = note.titled !== false && note.title.toLowerCase() !== holder.title.toLowerCase();
		linkInstead(note.id, holder.title, own ? note.title : null);
		taken?.typed();
		closeRetitle();
	}

	function closeRetitle() {
		retitle = null;
		offer = false;
		delArmed = false;
	}

	/** A doc that isn't ready doesn't take the title, so the save queue stores
	    and sends it; this also runs as the page closes. */
	function commitRetitle(id: string | undefined, accept = false) {
		const title = retitle;
		if (!id || title === null) return;
		if ((touched || accept) && taken?.bars(title)) return;
		closeRetitle();
		if (!touched && !accept) return;
		if (writeTyping(id, title) && commitTitle(id)) return;
		if (title.trim()) saves.setTitle(id, title);
	}

	function focusNow(node: HTMLInputElement) {
		node.value = retitle ?? '';
		node.focus();
		node.setSelectionRange(selectAll ? 0 : node.value.length, node.value.length);
	}

	function retitleKeydown(e: WithTarget<KeyboardEvent, HTMLInputElement>) {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		commitRetitle(noteId, true);
	}

	function copy(as: CopyAs) {
		if (!note) return;
		copyNote(note, as);
		void tapLight();
		menuSheet = false;
	}

	function deleteNote() {
		if (!note) return;
		if (!delArmed) {
			delArmed = true;
			return;
		}
		const id = note.id;
		menuSheet = false;
		deleting = true;
		notes.delete(id).then(
			() => void goto(resolve('/m/notes')),
			(err: unknown) => {
				deleting = false;
				recordError("couldn't delete note", err);
				error = messageOf(err);
			}
		);
	}

	let readersSheet = $state(false);
	/** Each open remounts the sheet's content, which stays through the slide
	    down; a sheet that emptied as it closed would shrink and cut the slide
	    short. */
	let readersOpens = $state(0);

	let tagSheet = $state(false);
	let addTag = $state('');
	// apart from the text filter, so a keystroke doesn't rescan the corpus
	const allTagCounts = $derived(tagSheet ? tagCounts(notes.all) : []);
	const suggestions = $derived(
		note ? tagSuggestions(allTagCounts, note.tags, addTag).slice(0, 8) : []
	);

	function setTags(next: string[]) {
		if (!note) return;
		void tapLight();
		saves.setTags(note.id, next);
	}

	function removeTag(tag: string) {
		if (note) setTags(note.tags.filter((t) => t !== tag));
	}

	function addTagText(text: string) {
		const tag = normalizeTag(text);
		addTag = '';
		// typing a tag the note already has adds nothing, even one outside the charset
		if (!note || !tag || note.tags.includes(tag) || note.tags.includes(text)) return;
		setTags([...note.tags, tag]);
	}
</script>

{#if note}
	<HereNow here={together?.here ?? []} />
	{#if editing}
		{#if !textarea}
			<div class="editor" use:initEditor use:clearKeyboard={'marginBottom'}></div>
		{:else}
			<textarea
				bind:this={ta}
				bind:value={draft}
				oninput={schedule}
				onblur={() => queueMicrotask(() => void (editing && done()))}
				placeholder="write…"
				autocapitalize="sentences"
				use:clearKeyboard={'marginBottom'}></textarea>
		{/if}
	{:else}
		{#if together?.following}
			<div class="follow-rule"></div>
		{/if}
		<!-- the "edit note" button is the keyboard path into editing -->
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div class="scroll" bind:this={scroller} onpointerdown={sel.sample} onclick={tapBelow}>
			<article>
				<div class="crest-band">
					<Crest
						seed={note.id}
						title={retitle ?? note.title}
						body={note.body}
						created={mintedAt(note.id)}
						author={authorOf(note)}
					>
						{#snippet sizer()}<h1>{retitle || note.title}</h1>{/snippet}
					</Crest>
					{#if retitle !== null}
						<input
							class="retitle"
							use:focusNow
							bind:this={retitleEl}
							bind:value={() => retitle ?? '', typeRetitle}
							onkeydown={retitleKeydown}
							onblur={() => commitRetitle(noteId)}
							placeholder="title"
							spellcheck="false"
							enterkeyhint="done"
							aria-label="title"
						/>
					{:else}
						<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
						<!-- a heading, not a button, so screen readers list it among the headings
						     and its text stays selectable. .kbentry is the keyboard path to the
						     same sheet. -->
						<h1 class:draft-label={note.titled === false} onclick={titleTap}>{note.title}</h1>
					{/if}
				</div>
				<!-- only the owner may retitle, so only the owner sees this line -->
				{#if taken?.holder && notes.owns(note)}
					{@const holder = taken.holder}
					<div class="taken-row">
						<TakenLine
							{holder}
							lasting
							canLink={note.body.trim() !== ''}
							onopen={() => openHeld(holder)}
							onlink={() => linkHeld(holder)}
							onchoose={() => rename(holder.title)}
						/>
					</div>
				{/if}
				{#if retitle !== null && offer}
					<!-- canceling pointerdown and mousedown keeps the field focused, so it
					     neither commits nor closes under the tap. -->
					<div
						class="menusheet offer"
						role="menu"
						aria-label="note actions"
						tabindex="-1"
						onpointerdown={(e) => e.preventDefault()}
						onmousedown={(e) => e.preventDefault()}
					>
						<button type="button" role="menuitem" class="item" onclick={() => copy('link')}
							>copy link</button
						>
						<button type="button" role="menuitem" class="item" onclick={() => copy('markdown')}
							>copy as markdown</button
						>
						<button type="button" role="menuitem" class="item" onclick={() => copy('rich')}
							>copy as rich text</button
						>
						<button
							type="button"
							role="menuitem"
							class="item"
							class:armed={delArmed}
							onclick={deleteNote}>{delArmed ? 'really delete?' : 'delete note'}</button
						>
					</div>
				{/if}
				<button
					type="button"
					class="kbentry"
					aria-haspopup="menu"
					aria-expanded={menuSheet}
					onclick={() => (menuSheet = true)}>note menu</button
				>
				<div class="meta">
					<div class="chips">
						{#each note.tags as t (t)}
							<a class="slip tag" href="{resolve('/m/notes')}?f={encodeURIComponent(t)}">{t}</a>
						{/each}
						<button
							type="button"
							class="slip tag ghost"
							aria-label="edit tags"
							onclick={() => {
								addTag = '';
								tagSheet = true;
							}}>+</button
						>
					</div>
					<ReadersMark
						{note}
						phone
						open={readersSheet}
						onclick={() => {
							readersOpens++;
							readersSheet = true;
						}}
					/>
					<div class="stamp">
						<button
							type="button"
							class="dateline"
							onclick={() => (metaFor = metaFor === note.id ? null : note.id)}
							><Dateline {note} /></button
						>
						{#if metaFor === note.id}<MetaCard {note} onclose={() => (metaFor = null)} />{/if}
					</div>
				</div>
				<button type="button" class="kbentry" onclick={() => edit()}>edit note</button>
				<Md id={note.id} body={note.body} onlink={open} ontoggle={toggleTodo} onblocktap={edit} />
				{#if !tappable}
					<button type="button" class="ghostblock" onclick={() => edit(0)}>write…</button>
				{/if}
				{#if backlinks.length || stubBacklinks.length}
					<section class="backlinks">
						<div class="label">backlinks</div>
						{#each backlinks as b (b.id)}
							{@const ink = pageInk(b)}
							<a
								href={resolve('/m/n/[id]', { id: b.id })}
								class:draft-label={b.titled === false}
								class:author-ink={ink !== null}
								style:--author={ink}>{b.title}</a
							>
						{/each}
						<!-- a stub has no address, so its link discovers the page -->
						{#each stubBacklinks as b (b.id)}
							{@const ink = pageInk(b)}
							<button
								type="button"
								class:author-ink={ink !== null}
								style:--author={ink}
								onclick={() => open(b.title)}>{b.title}</button
							>
						{/each}
					</section>
				{/if}
			</article>
		</div>
		<BottomSheet bind:open={menuSheet}>
			<div class="menusheet" role="menu" aria-label="note actions">
				{#if notes.owns(note)}
					<button type="button" role="menuitem" class="item" onclick={() => rename()}>rename</button
					>
				{/if}
				<button type="button" role="menuitem" class="item" onclick={() => copy('link')}
					>copy link</button
				>
				<button type="button" role="menuitem" class="item" onclick={() => copy('markdown')}
					>copy as markdown</button
				>
				<button type="button" role="menuitem" class="item" onclick={() => copy('rich')}
					>copy as rich text</button
				>
				{#if notes.owns(note)}
					<button
						type="button"
						role="menuitem"
						class="item"
						class:armed={delArmed}
						onclick={deleteNote}>{delArmed ? 'really delete?' : 'delete note'}</button
					>
				{/if}
			</div>
		</BottomSheet>
		<BottomSheet bind:open={readersSheet}>
			{#if readersOpens > 0 && notes.owns(note)}
				{#key `${note.id} ${readersOpens}`}
					<Readers {note} phone asks={() => liveDoc?.live?.meta.get('title')} />
				{/key}
			{/if}
		</BottomSheet>
		<BottomSheet bind:open={tagSheet}>
			<div class="tagsheet">
				<div class="label">tags</div>
				{#if note.tags.length}
					<div class="cur">
						{#each note.tags as t (t)}
							<button
								type="button"
								class="slip tag"
								aria-label="remove tag {t}"
								onclick={() => removeTag(t)}>{t}<span class="x">×</span></button
							>
						{/each}
					</div>
				{/if}
				<input
					class="add"
					type="text"
					placeholder="add tag…"
					enterkeyhint="done"
					autocapitalize="none"
					autocomplete="off"
					spellcheck="false"
					value={addTag}
					oninput={(e) => (addTag = keepChars(e.currentTarget, typedTag))}
					onkeydown={(e) => {
						if (e.key === 'Enter') {
							e.preventDefault();
							addTagText(addTag);
						}
					}}
				/>
				{#if suggestions.length}
					<div class="label">suggestions</div>
					<div class="sug">
						{#each suggestions as s (s.tag)}
							<button type="button" class="slip tag" onclick={() => addTagText(s.tag)}
								>{s.tag}</button
							>
						{/each}
					</div>
				{/if}
			</div>
		</BottomSheet>
	{/if}
	{#if error}
		<div class="floaterr" role="alert" use:clearKeyboard={'transform'}>couldn't save — {error}</div>
	{/if}
{:else if notes.loaded && !deleting}
	<div class="missing">
		<p>{notes.cached ? 'not available offline' : 'note not found'}</p>
		<a href={resolve('/m/notes')}>back to notes</a>
	</div>
{:else if notes.error}
	<LoadError />
{/if}

<style>
	.scroll {
		/* MetaCard's width cap */
		--column: calc(100vw - 2 * var(--space-4));
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: calc(var(--space-2) + var(--safe-top)) var(--space-4) var(--space-4);
	}
	.editor {
		flex: 1;
		min-height: 0;
		overflow: hidden;
	}
	/* must match the textarea rule below */
	.editor :global(.cm-scroller) {
		font-family: var(--serif);
		font-size: var(--editor-size-m);
		line-height: 1.6;
	}
	.editor :global(.cm-content) {
		padding: calc(var(--space-2) + var(--safe-top)) var(--space-4) var(--space-4);
		caret-color: var(--ink);
	}
	.editor :global(.cm-placeholder) {
		color: var(--muted);
		opacity: 0.7;
	}
	textarea {
		flex: 1;
		min-height: 0;
		width: 100%;
		resize: none;
		border: none;
		background: none;
		color: var(--ink);
		font-family: var(--serif);
		font-size: var(--editor-size-m);
		line-height: 1.6;
		outline: none;
		padding: calc(var(--space-2) + var(--safe-top)) var(--space-4) var(--space-4);
	}
	textarea::placeholder {
		color: var(--muted);
		opacity: 0.7;
	}
	.floaterr {
		position: relative;
		z-index: var(--z-nav);
		border-top: 1px solid var(--hairline);
		background: var(--surface);
		padding: var(--space-2) var(--space-4);
		font: 400 calc(0.75rem * var(--ui-scale)) var(--mono);
		color: var(--brass-fill);
	}
	/* off the crest, so it stays legible, and outside the chips' scroller, so
	   it doesn't scroll off with them */
	.stamp {
		position: relative;
		flex: none;
	}
	.dateline {
		min-height: 0;
		padding: 0;
		border: 0;
		background: none;
		font: 400 calc(0.8125rem * var(--ui-scale)) var(--mono);
		color: var(--muted);
		white-space: nowrap;
		cursor: pointer;
	}
	/* the tap target, as the ghost chip's */
	.dateline::before {
		content: '';
		position: absolute;
		inset: -10px -4px;
	}
	.crest-band {
		/* The sizer measures this wrapping title as one line, so a long title fills the
		   plateau to its cap. A narrow ramp keeps the end of a wrapped line covered. */
		--teg-fade-lead: var(--space-4);
		--teg-fade-min-ramp: 10%;
		position: relative;
		overflow: hidden;
		margin: var(--space-4) calc(-1 * var(--space-4)) var(--space-3);
		padding: var(--space-3) var(--space-4);
		border-top: 1px solid var(--hairline);
		border-bottom: 1px solid var(--hairline);
	}
	.crest-band h1 {
		position: relative;
		z-index: 2;
	}
	/* The heading's tap opens the note menu, so its box must end where the words
	   do. Direct child only, because the crest's hidden sizer is an h1 too, and
	   its width sizes the fade. */
	.crest-band > h1 {
		width: fit-content;
	}
	.follow-rule {
		position: fixed;
		top: var(--safe-top);
		right: 0;
		left: 0;
		z-index: var(--z-nav);
		height: 3px;
		background: var(--electric);
		pointer-events: none;
	}
	h1,
	.retitle {
		margin: var(--space-2) 0 var(--space-2);
		font-family: var(--serif-t);
		font-size: calc(1.375rem * var(--title-scale));
		font-weight: 600;
		line-height: 1.3;
	}
	.retitle {
		position: relative;
		display: block;
		width: 100%;
		padding: 0;
		border: none;
		background: none;
		color: var(--ink);
		outline: none;
	}
	.retitle::placeholder {
		color: var(--muted);
		opacity: 0.7;
	}
	.meta {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin: 0 0 var(--space-5);
	}
	.taken-row {
		margin: 0 0 var(--space-3);
	}
	/* the block padding keeps the fold's overshoot and the slip's shadow
	   unclipped; the inline padding fits the ghost's tap halo inside the
	   scroller. min-width lets the chips give way to the date. */
	.chips {
		--ramp: var(--space-6);
		display: flex;
		flex: 1;
		align-items: center;
		gap: var(--space-2);
		min-width: 0;
		padding: 2px calc(10px + var(--ramp)) 4px 0;
		overflow: auto hidden;
		overscroll-behavior: contain;
		scrollbar-width: none;
		-webkit-mask-image: linear-gradient(to right, #000 calc(100% - var(--ramp)), transparent);
		mask-image: linear-gradient(to right, #000 calc(100% - var(--ramp)), transparent);
	}
	.meta .tag {
		flex: none;
		white-space: nowrap;
	}
	.tag {
		display: inline-block;
		font: 400 calc(0.75rem * var(--ui-scale)) var(--mono);
		padding: 3px var(--space-3);
		text-decoration: none;
	}
	/* chip-sized, with an invisible halo as the tap target */
	.meta .tag.ghost {
		cursor: pointer;
		min-height: 0;
		padding: 3px var(--space-3);
	}
	.meta .tag.ghost::before {
		content: '';
		position: absolute;
		inset: -10px;
	}
	/* matches NotePane's backlinks. The underline is text-decoration, not a
	   border, so the touch padding can't move it off the glyphs. */
	.backlinks {
		margin-top: var(--space-6);
		border-top: 1px solid var(--hairline);
		padding-top: var(--space-3);
	}
	.backlinks .label {
		font: 400 calc(0.625rem * var(--ui-scale)) var(--mono);
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--muted);
		margin-bottom: var(--space-2);
	}
	.backlinks a,
	.backlinks button {
		display: block;
		width: fit-content;
		font-family: var(--list-face);
		font-size: calc(0.9375rem * var(--list-scale));
		color: var(--sage);
		text-decoration: underline;
		text-decoration-color: color-mix(in srgb, var(--sage) 45%, transparent);
		text-decoration-thickness: 1px;
		text-underline-offset: 3px;
		padding: var(--space-2) 0;
	}
	:global(html[data-list-titles='sans']) .backlinks :is(a, button) {
		font-size: calc(0.875rem * var(--list-scale));
	}
	.backlinks button {
		min-height: 0;
		border: 0;
		background: none;
		text-align: left;
		cursor: pointer;
	}
	.backlinks .author-ink {
		text-decoration-color: var(--author-rest);
	}
	.backlinks .author-ink:hover {
		text-decoration-color: var(--author-full);
	}
	.menusheet {
		display: flex;
		flex-direction: column;
		padding: var(--space-2) 0 var(--space-3);
	}
	.menusheet.offer {
		padding: 0 0 var(--space-2);
		border-bottom: 1px solid var(--hairline);
	}
	.menusheet .item {
		font: 400 calc(0.9375rem * var(--ui-scale)) var(--mono);
		color: var(--ink);
		text-align: left;
		background: none;
		border: 0;
		border-radius: var(--radius-sm);
		padding: var(--space-3) var(--space-4);
		cursor: pointer;
	}
	.menusheet .item.armed {
		color: var(--brass);
		font-style: italic;
	}

	.tagsheet {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
		padding: 0 var(--space-4) var(--space-5);
		overflow-y: auto;
		overscroll-behavior: contain;
	}
	.tagsheet .label {
		font: 400 calc(0.625rem * var(--ui-scale)) var(--mono);
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.tagsheet .cur,
	.tagsheet .sug {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}
	.tagsheet .tag {
		font-size: calc(0.875rem * var(--ui-scale));
		padding: var(--space-2) var(--space-3);
		cursor: pointer;
	}
	.tagsheet .cur .tag .x {
		color: var(--muted);
		margin-left: var(--space-2);
	}
	/* iOS zooms the page on focusing a control under 16px, so the ui dial may
	   grow this and never shrink it */
	.tagsheet .add {
		font: 400 max(16px, calc(1rem * var(--ui-scale))) var(--mono);
		color: var(--ink);
		background: none;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		padding: var(--space-2) var(--space-3);
		min-height: var(--tap-target);
		outline: none;
	}
	.tagsheet .add::placeholder {
		color: var(--muted);
		opacity: 0.7;
	}

	.kbentry {
		position: absolute;
		width: 1px;
		height: 1px;
		/* base.css's tap-target floor would leave a 44px strip */
		min-height: 0;
		overflow: hidden;
		clip-path: inset(50%);
		border: 0;
		padding: 0;
	}
	.kbentry:focus-visible {
		position: static;
		width: auto;
		height: auto;
		clip-path: none;
		min-height: var(--tap-target);
		padding: var(--space-2) var(--space-3);
		font: 400 calc(0.8125rem * var(--ui-scale)) var(--mono);
		color: var(--ink);
		background: none;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
	}
	.ghostblock {
		display: block;
		width: 100%;
		min-height: var(--tap-target);
		padding: 0;
		border: none;
		background: none;
		text-align: left;
		font-family: var(--serif);
		font-size: calc(1.0625rem * var(--note-scale));
		line-height: 1.6;
		color: var(--muted);
		opacity: 0.7;
		cursor: text;
	}
	.missing {
		margin: auto;
		text-align: center;
		font-size: calc(0.875rem * var(--ui-scale));
		color: var(--muted);
		padding: var(--space-4);
	}
	.missing a {
		color: var(--sage);
	}
</style>
