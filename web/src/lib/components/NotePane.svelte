<script lang="ts">
	import { tick, untrack } from 'svelte';

	import { recordError } from '$lib/report/errors';
	import {
		collabTargetOf,
		loadBlockEditor,
		loadEditor,
		loadParaEditor,
		type BlockEditorHandle,
		type BlockIntent,
		type EditorHandle
	} from '$lib/app/editor-chunk';
	import { color } from '$lib/app/color.svelte';
	import { surfaceError } from '$lib/app/errors';
	import { prefs } from '$lib/app/prefs.svelte';
	import { chrome, drawNote } from '$lib/app/selection';
	import { selectionBar } from '$lib/app/selection-format.svelte';
	import {
		apartOf,
		app,
		NOT_APART,
		type InsertSession,
		type NotePaneState
	} from '$lib/app/state.svelte';
	import { listHolding, tour, walkEnd } from '$lib/app/tour.svelte';
	import { clickedStop, stopElement } from '$lib/app/stop-click';
	import PaneClose from '$lib/components/PaneClose.svelte';
	import { isEscChord, isOverlayChord, keepChars, targetEl, type WithTarget } from '$lib/dom';
	import { authorOf, inkOf, linkInk, pageInk } from '$lib/notes/author';
	import CheckGlyph from '$lib/notes/CheckGlyph.svelte';
	import {
		acquireDoc,
		commitTitle,
		linkInstead,
		typingHere,
		writeTyping,
		type NoteDocHandle
	} from '$lib/notes/docs-chunk';
	import { blockBounds, lineCol, lineEnd, lineStart, setApart, tapPos } from '$lib/notes/edit';
	import { jumpFootnote, type FootnoteEnd } from '$lib/notes/fnjump';
	import ImageBlock from '$lib/notes/ImageBlock.svelte';
	import { kpFonts, kpHyphen, kpLayout, measurerOf } from '$lib/notes/kp.svelte';
	import { installKpCopy } from '$lib/notes/kp-copy';
	import {
		cursorTargets,
		foldCounts,
		itemPath,
		ordLabel,
		parseBlocks,
		softBreaks,
		type Block,
		type CursorTarget,
		type Inline,
		type ListItem
	} from '$lib/notes/md';
	import { mintedAt } from '$lib/notes/minted';
	import type { ReaderView } from '$lib/notes/reader-presence';
	import { diffSplice } from '$lib/notes/splice';
	import { notes } from '$lib/notes/store.svelte';
	import { emptyDraft, givesWay, openHolder, TakenTitle } from '$lib/notes/taken.svelte';
	import { fieldTitle, type Taken } from '$lib/notes/title';
	import { takeFieldTitle } from '$lib/notes/title-field';
	import { tagCounts, tagSuggestions, typedTag } from '$lib/notes/tags';
	import { caretAt, isJustified, renderedPrefix, type StopOf } from '$lib/notes/tap-prefix';
	import { Together } from '$lib/notes/together.svelte';
	import type { Note } from '$lib/notes/types';
	import Crest from '$lib/nomai/Crest.svelte';

	import Dateline from './Dateline.svelte';
	import FormatBar from './FormatBar.svelte';
	import HereNow from './HereNow.svelte';
	import MetaCard from './MetaCard.svelte';
	import Readers from './Readers.svelte';
	import ReadersMark from './ReadersMark.svelte';
	import TakenLine from './TakenLine.svelte';

	let {
		pane,
		width,
		bar = false
	}: { pane: NotePaneState; width: number; bar?: boolean } = $props();

	/** The doc's observer keeps the store up to date with remote edits. */
	let liveDoc: NoteDocHandle | null = null;
	let titleEl = $state<HTMLInputElement>();
	let together = $state.raw<Together | null>(null);
	let taken = $state.raw<TakenTitle | null>(null);
	$effect(() => {
		const handle = acquireDoc(pane.id);
		liveDoc = handle;
		const t = (together = new Together(handle, readerView));
		const held = (taken = new TakenTitle(pane.id, handle));
		const cur = untrack(() => pane.cur);
		void handle.whenReady.then(() => {
			const typing = typingHere(pane.id);
			// The field takes the keyboard and commits on blur, so it must not open in
			// a pane someone is using.
			const active = document.activeElement ?? document.body;
			const untouched =
				app.focused() === pane &&
				app.mode === 'reader' &&
				pane.cur === cur &&
				(active === document.body || active === bodyEl);
			if (typing === null || pane.given !== undefined || !untouched) return;
			// Unfocused, the field would close at once and commit.
			titleFocused = true;
			app.giveTitle(pane, typing);
		});
		return () => {
			if (pane.given !== undefined) commitField();
			t.destroy();
			together = null;
			held.destroy();
			taken = null;
			liveDoc = null;
			handle.release();
		};
	});

	/** Null while CodeMirror edits the whole note. */
	function readerView(): ReaderView | null {
		if (!bodyEl) return null;
		const blocks = [...bodyEl.querySelectorAll<HTMLElement>('[data-stop]')].flatMap((el) => {
			const t = targets[Number(el.dataset.stop)];
			return t ? [{ el, line: t.line, lend: t.lend }] : [];
		});
		const body = picture ? picture.body : (note?.body ?? '');
		const open = blockEdit && {
			head: blockEdit.head,
			tail: blockEdit.tail,
			// an unbound editor's offsets are into its own text
			range: session?.bound ? blockEdit.range : undefined
		};
		return { host: bodyEl, scroller: bodyEl, body, blocks, chrome, open };
	}

	$effect(() => {
		void [bodyEl, blocks, kpWidth, targets, picture];
		together?.refresh();
	});

	/** .body's horizontal padding, doubled. */
	const BODY_PAD_X = 44;
	/** Stack's `.pane` right border. */
	const PANE_BORDER = 1;
	/** The height at the body's top and bottom where a drag scrolls it. */
	const DRAG_BELT = 24;
	/** The most that a drag scrolls the body in one frame. */
	const DRAG_STEP = 30;

	const note = $derived(notes.byId(pane.id));
	const vim = $derived(prefs.vim === 'on');
	const drawn = (inline: Inline[]) => (prefs.breaks === 'on' ? inline : softBreaks(inline));
	/** A session belongs to the pane it started on, whatever has focus. */
	const session = $derived(
		app.insert?.on === 'note' && app.insert.pane === pane ? app.insert : null
	);
	/** A session without a block edits the whole note in CodeMirror. */
	const editing = $derived(session !== null && !session.block);
	/** A modeless session hosts the editor in one block, and the rest renders. */
	const blockEdit = $derived(session?.block ?? null);
	/** The note that a block session draws around its editor. */
	const picture = $derived(session?.block?.picture ?? null);
	/** The line of the rendered block that hosts the editor, in the picture's
	    lines. The editor's line can be ahead of it. A new block has none;
	    until its blank lines are written, its line can be the next block's. */
	const hostLine = $derived(picture && !blockEdit?.apart ? picture.line : -1);
	// When another device deletes the note, Svelte removes its body with the focused editor in it.
	// The editor's blur then fires during the template update, where a write to state throws.
	// So no blur ends the session of a note that is gone.
	$effect(() => {
		if (session && !note) app.exitSessionOf(session, null);
	});
	// Not app.blocksOf, which reads the whole corpus, so a keystroke in another
	// pane would re-parse this one. A block session renders its picture, or each
	// keystroke in the editor would move the host's slot.
	const blocks = $derived(parseBlocks(picture ? picture.body : (note?.body ?? '')));
	const apart = $derived(
		picture && blockEdit?.apart ? apartOf(blocks, picture.body, picture.caret) : NOT_APART
	);
	const closed = $derived(picture?.closed ?? pane.closed);

	/** A destroyed or moved element ends the editor's session, so the key of
	    a loop around the editor must never change, nor its order. */
	const position = (p: number): number | string => p;
	/** The keys of the loop of blocks, whose step at `now` contains the editor
	    and was at `was` at open. They keep one order: below `was`, the `x`
	    keys, `was`, and above `was`. */
	function keyFrom(was: number, now: number): (p: number) => number | string {
		const d = now - was;
		return (p) => (p === now ? was : p > now ? p - d : p < was ? p : `x${p}`);
	}
	/** The keys of a loop of items whose item at line `now` is on the open
	    item's path and was on line `was`. An item after that one is below the
	    open block, so its key, shifted by `d`, is more than `was`. */
	function pathKey(was: number, now: number, d: number): (line: number) => number | string {
		return (l) => (l === now ? was : l > now ? l - d : l < was ? l : `x${l}`);
	}
	const stepOf = (bs: Block[], line: number) =>
		bs.findIndex((b) => (b.kind === 'list' ? itemPath([b], line) !== null : b.line === line));
	const rowOf = (body: string, caret: number) => lineCol(body, caret)[0];
	const moved = $derived(picture !== null && session !== null && picture.body !== session.body);
	/** The editor's places in the text at open, while the picture differs from it. */
	const opened = $derived.by(() => {
		if (!moved || !session?.block) return null;
		const was = parseBlocks(session.body);
		const apartAt = session.block.apart ? apartOf(was, session.body, session.caret).at : -1;
		const step = session.block.apart ? apartAt : stepOf(was, session.line);
		const path = session.block.apart ? [] : (itemPath(was, session.line) ?? []);
		return {
			step: step < was.length ? step : -1,
			path: path.map((it) => it.line),
			line: session.block.apart ? rowOf(session.body, session.caret) : session.line
		};
	});
	/** The keys of every loop of the note while the picture differs from the
	    text at open. Everything below the editor shifts by the lines added
	    above it, so its elements keep their keys. */
	const keys = $derived.by(() => {
		if (!opened || !picture) return null;
		const apartNow = blockEdit?.apart === true;
		const now = apartNow
			? apart.at < blocks.length
				? apart.at
				: -1
			: stepOf(blocks, picture.line);
		const line = apartNow ? rowOf(picture.body, picture.caret) : picture.line;
		const d = line - opened.line;
		const nowPath = apartNow ? [] : (itemPath(blocks, picture.line) ?? []);
		const path = nowPath.flatMap((item, k) => {
			const was = opened.path[k];
			return was === undefined ? [] : [{ item, key: pathKey(was, item.line, d) }];
		});
		const step = opened.step >= 0 && now >= 0 ? keyFrom(opened.step, now) : position;
		const below = (l: number): number | string => (l > line ? l - d : l);
		return { step, path, below };
	});
	const blockKey = $derived(keys?.step ?? position);
	function itemKey(items: ListItem[], depth: number): (line: number) => number | string {
		const on = keys?.path[depth];
		if (on && items.includes(on.item)) return on.key;
		return keys?.below ?? position;
	}
	const targets = $derived(cursorTargets(blocks, (f) => closed.includes(f)));
	const isFocused = $derived(app.focused() === pane);
	const cursorLine = $derived(
		vim && isFocused && app.mode === 'reader' && !app.tagRow
			? app.targetAt(pane, targets)?.line
			: -1
	);

	/** The block a session just left, washed for a moment. Only when the session
	    ends; after a move to another block, its old line can be a different block. */
	let settleLine = $state(-1);
	let settleTimer: ReturnType<typeof setTimeout> | undefined;
	let lastEdit = -1;
	$effect(() => {
		const cur = blockEdit?.line ?? -1;
		if (lastEdit >= 0 && cur < 0) {
			settleLine = lastEdit;
			clearTimeout(settleTimer);
			settleTimer = setTimeout(() => (settleLine = -1), 400);
		}
		// a new block left without text has no written line to settle
		lastEdit = blockEdit?.blank ? -1 : cur;
	});
	// $lib/app/screen reads `data-stop` to find the stops on screen (H/L, ^D/^U).
	const stopOf = $derived(new Map(targets.map((t, i) => [t.line, i])));
	const backlinks = $derived(note ? notes.backlinksOf(note) : []);
	const stubBacklinks = $derived(note ? notes.stubsTo(note) : []);
	const fleuron = $derived.by(() => {
		const end = note?.id === tour.finished ? walkEnd(note.body) : null;
		return end === null ? -1 : listHolding(blocks, end);
	});
	const menuOpen = $derived(isFocused && app.noteMenu !== null);
	const readersOpen = $derived(app.readersCard?.pane === pane);
	let metaOpen = $state(false);

	let bodyEl = $state<HTMLElement | null>(null);

	/** The browser's scroll anchoring keeps the editor still only for lines above
	    the visible part, so anchoring is off between the two reads. */
	let editorAt: { el: Element; top: number } | null = null;
	$effect.pre(() => {
		void picture?.body;
		const el = bodyEl?.querySelector('.blk');
		if (!bodyEl || !el || untrack(() => together?.following)) return;
		editorAt = { el, top: el.getBoundingClientRect().top };
		bodyEl.style.overflowAnchor = 'none';
	});
	$effect(() => {
		void picture?.body;
		if (!bodyEl || !editorAt) return;
		const { el, top } = editorAt;
		if (el.isConnected) bodyEl.scrollTop += el.getBoundingClientRect().top - top;
		editorAt = null;
		bodyEl.style.overflowAnchor = '';
	});
	/** Null until the editor chunk loads, and again once the session ends. */
	let editor: EditorHandle | null = null;

	/** The justifier's style probe, a hidden `.body > *`, so the rules that style
	    real paragraphs style it too. */
	let kpProbe = $state<HTMLElement | null>(null);
	let kpWidth = $state(0);

	// KP lines are one block element each, so a selection across them would
	// copy hard newlines that were never written; the handler re-joins them.
	$effect(() => {
		if (!bodyEl) return;
		return installKpCopy(bodyEl, selectedSource);
	});

	/** keys.ts handles Escape. */
	function closeAway(open: boolean, inside: string, close: () => void) {
		if (!open) return;
		const away = (e: PointerEvent) => {
			if (!targetEl(e)?.closest(inside)) close();
		};
		document.addEventListener('pointerdown', away, true);
		return () => document.removeEventListener('pointerdown', away, true);
	}
	$effect(() => closeAway(menuOpen, '.menu, .title', () => app.noteMenu?.close()));
	$effect(() =>
		closeAway(readersOpen, '.readers-card, .readers-mark', () => app.readersCard?.close())
	);

	const cursorIntoView = () =>
		bodyEl?.querySelector('.blk-cur')?.scrollIntoView({ block: 'nearest' });
	/** The body may have scrolled away from the cursor since the cursor last
	    moved, so the relayout effect must not scroll back to it. */
	let strayed = false;

	// also on a fold change, since unfolding rows above the cursor can push it out of view
	$effect(() => {
		void cursorLine;
		void pane.closed;
		strayed = false;
		cursorIntoView();
	});
	// the probe's width, the webfonts and the hyphenation chunk each reflow every block after mount
	$effect(() => {
		void [kpWidth, kpFonts.version, kpHyphen.version];
		if (!strayed && !untrack(() => together?.following)) cursorIntoView();
	});

	// PageDown and the arrows scroll the focused element. A focus call while a
	// press blurs an editor makes the browser drop the press, so this waits for
	// the press to end.
	$effect(() => {
		const el = bodyEl;
		if (!el || !isFocused || vim || app.mode !== 'reader' || pane.given !== undefined) return;
		const take = () => {
			const active = document.activeElement;
			if (active === document.body || active?.matches('.body[data-note]'))
				el.focus({ preventScroll: true });
		};
		if (!document.documentElement.matches(':active')) return take();
		window.addEventListener('pointerup', take, { once: true });
		return () => window.removeEventListener('pointerup', take);
	});

	/** A discover finds the page for the viewer, so never on hover, and never on
	    a touch, which can start a scroll. */
	function press(e: PointerEvent, title: string) {
		const mouse = e.pointerType === 'mouse' && e.button === 0;
		if (mouse && note && notes.linkState(title).kind === 'stub')
			void notes.discover(title, note.id);
	}

	/** Shift-click replaces the panes to the right, as Shift-Enter does. */
	function follow(e: MouseEvent, title: string) {
		e.preventDefault();
		app.followTitle(title, e.shiftKey);
	}

	/** A draft's label isn't a title, so a draft backlink opens by id. */
	function followBacklink(e: MouseEvent, b: Note) {
		if (b.titled !== false) return follow(e, b.title);
		e.preventDefault();
		app.openNote(b.id, e.shiftKey);
	}

	/** The selection at a plain mouse press in the body. */
	let pressedOn: Range | null = null;
	function bodyPress(e: PointerEvent) {
		strayed = true;
		const sel = document.getSelection();
		const plain = e.pointerType === 'mouse' && !e.shiftKey;
		pressedOn = plain && sel?.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
		const blk = targetEl(e)?.closest('.blk');
		if (!plain || e.button !== 0 || vim || !blk) return;
		// An editor keeps a drag's selection inside its own block, so once the
		// drag leaves the block the pane moves the selection's free end itself.
		const drag = new AbortController();
		const opts = { signal: drag.signal };
		let left = false;
		const follow = (move: PointerEvent) => {
			if (move.pointerId !== e.pointerId) return;
			// A release outside the window doesn't send a pointerup, so `buttons` ends the drag too.
			if (move.type !== 'pointermove' || !(move.buttons & 1)) drag.abort();
			else if (left) dragTo(move.clientX, move.clientY, drag.signal);
			else if (dragOut(blk, move)) {
				left = true;
				void tick().then(() => keepAnchor(drag.signal));
			}
		};
		for (const type of ['pointermove', 'pointerup', 'pointercancel'] as const)
			window.addEventListener(type, follow, opts);
		// The press point is in the text that the pane selects, and the
		// browser would start a drag-and-drop of that text.
		const selecting = (start: DragEvent) => {
			if (left) start.preventDefault();
		};
		window.addEventListener('dragstart', selecting, opts);
	}

	/** Chrome updates a drag's selection in each frame, and once the editor is
	    gone it can move the fixed end as well as the free one. */
	function keepAnchor(drag: AbortSignal) {
		const sel = document.getSelection();
		const node = sel?.anchorNode;
		if (!sel || !node || drag.aborted) return;
		const offset = sel.anchorOffset;
		const restore = () => {
			const moved = sel.anchorNode !== node || sel.anchorOffset !== offset;
			if (moved && sel.focusNode && node.isConnected)
				sel.setBaseAndExtent(node, offset, sel.focusNode, sel.focusOffset);
		};
		document.addEventListener('selectionchange', restore, { signal: drag });
		drag.addEventListener('abort', restore, { once: true });
	}

	function dragOut(blk: Element, e: PointerEvent): boolean {
		const r = blk.getBoundingClientRect();
		const out = e.clientY < r.top || e.clientY > r.bottom;
		const near = out ? nearStop(e.clientX, e.clientY) : null;
		return near !== null && leaveTo(near.el, near.target, near.x, near.y);
	}

	let dragFrame = 0;
	let dragTop = 0;
	/** Moves the selection's free end to the stop nearest to the point. While
	    the point is in the belt at the body's top or bottom edge, each frame
	    scrolls the body, unless the browser's drag scrolled it in that frame. */
	function dragTo(x: number, y: number, drag: AbortSignal, frame = false) {
		cancelAnimationFrame(dragFrame);
		const el = bodyEl;
		const sel = document.getSelection();
		if (!el || !sel?.rangeCount || drag.aborted) return;
		const r = el.getBoundingClientRect();
		const [lo, hi] = [r.top + DRAG_BELT, r.bottom - DRAG_BELT];
		const past = y < lo ? y - lo : y > hi ? y - hi : 0;
		const step = Math.sign(past) * Math.min(Math.ceil(Math.abs(past) / 2), DRAG_STEP);
		if (frame && el.scrollTop === dragTop) el.scrollTop += step;
		const near = nearStop(x, inside(y, r.top, r.bottom));
		const c = near && caretAt(near.x, near.y);
		if (c && near.el.contains(c.node)) sel.extend(c.node, c.offset);
		const still = frame && el.scrollTop === dragTop;
		dragTop = el.scrollTop;
		if (past && !still) dragFrame = requestAnimationFrame(() => dragTo(x, y, drag, true));
	}

	/* `click`, not `mousedown`, because at mousedown a click looks the same as the
	   start of a selecting drag. */
	function bodyClick(e: MouseEvent) {
		const t = targetEl(e);
		const interactive = t?.closest('a, button, input, .blk') != null;
		const sel = document.getSelection();
		const now = sel?.rangeCount ? sel.getRangeAt(0) : null;
		// A click in selected text keeps the selection here, so isCollapsed alone would report a drag.
		const kept =
			now !== null &&
			now.startContainer === pressedOn?.startContainer &&
			now.startOffset === pressedOn.startOffset &&
			now.endContainer === pressedOn.endContainer &&
			now.endOffset === pressedOn.endOffset;
		const dragged = sel?.isCollapsed === false && !kept;
		const blank = blocks.length === 0 && t !== null && !t.closest('.tagrow');
		const last = bodyEl?.lastElementChild?.getBoundingClientRect().bottom ?? Infinity;
		const below = t === bodyEl && e.clientY > last;
		const stop = t === null ? null : clickedStop(t);
		const target = stop === null ? undefined : targets[stop];
		const el = t === null ? null : stopElement(t);
		const beside = stop === null && !t?.closest('.tagrow, .colophon');
		if (t === null || interactive || dragged) return;
		if (!vim && (blank || below)) app.appendBlock(pane);
		else if (target && t.closest('.cb')) app.toggleCheckboxAt(pane, target.line);
		else if (!vim && target && el) editAt(el, target, e.clientX, e.clientY);
		else if (!vim && beside) {
			const { top, bottom } = stopSpan();
			if (e.clientY >= top && e.clientY <= bottom) openAtPoint(e.clientX, e.clientY);
		} else if (vim && target && stop !== null && app.mode === 'reader') {
			// the body doesn't draw a block cursor while the tag row has the cursor
			app.tagRow?.close();
			app.focusPane(pane);
			app.cursorTo(stop);
		}
	}

	function stopSpan(): { top: number; bottom: number } {
		const stops = bodyEl?.querySelectorAll('[data-stop]') ?? [];
		return {
			top: stops[0]?.getBoundingClientRect().top ?? Infinity,
			bottom: stops[stops.length - 1]?.getBoundingClientRect().bottom ?? -Infinity
		};
	}

	/** The stop whose box is nearest to `y`, the lower one on a tie. The stops
	    are in vertical order, so a click measures only a few of a long note. */
	function stopAtPoint(_x: number, y: number): number | null {
		const stops = bodyEl?.querySelectorAll<HTMLElement>('[data-stop]') ?? [];
		const gap = (el: HTMLElement) => {
			const r = el.getBoundingClientRect();
			return Math.max(r.top - y, y - r.bottom, 0);
		};
		let lo = 0;
		let hi = stops.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (stops[mid]!.getBoundingClientRect().bottom < y) lo = mid + 1;
			else hi = mid;
		}
		const above = stops[lo - 1];
		const below = stops[lo];
		const near = above && (!below || gap(above) < gap(below)) ? above : below;
		return near ? Number(near.dataset.stop) : null;
	}

	function bodyDrop(e: DragEvent) {
		const files = Array.from(e.dataTransfer?.files ?? []);
		if (!vim && !e.defaultPrevented && files.length) {
			e.preventDefault();
			app.focusPane(pane);
			const stop = e.clientY > stopSpan().bottom ? null : stopAtPoint(e.clientX, e.clientY);
			const id = pane.id;
			let line = stop === null ? null : (targets[stop]?.line ?? null);
			import('$lib/blobs/paste')
				.then((m) =>
					m.dropFiles(
						files,
						{
							connected: () => app.panes.includes(pane) && pane.id === id,
							edges: () => ({ atStart: true, atEnd: true }),
							insert: (text) => void (line = app.insertLinesAfter(pane, line, text))
						},
						{ note: () => id }
					)
				)
				.catch(surfaceError("can't add that file"));
		}
	}

	const inside = (v: number, lo: number, hi: number) =>
		hi - lo > 2 ? Math.min(Math.max(v, lo + 1), hi - 1) : (lo + hi) / 2;

	function nearStop(x: number, y: number) {
		const stop = stopAtPoint(x, y);
		const el = bodyEl?.querySelector<HTMLElement>(`[data-stop="${stop}"]`);
		const target = stop === null ? undefined : targets[stop];
		if (!el || !target) return null;
		const r = el.getBoundingClientRect();
		return { el, target, x: inside(x, r.left, r.right), y: inside(y, r.top, r.bottom) };
	}

	function openAtPoint(x: number, y: number): boolean {
		const near = nearStop(x, y);
		if (near) editAt(near.el, near.target, near.x, near.y);
		return near !== null;
	}

	/** The caret keeps its place on the screen while the body scrolls a page under it. */
	function page(s: InsertSession, intent: Extract<BlockIntent, { kind: 'page' }>, body: string) {
		const el = bodyEl;
		if (!el) return;
		const room = intent.dir > 0 ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
		if (room < 1) {
			app.blockIntent(s, { kind: 'jump', to: intent.dir > 0 ? 'last' : 'first' }, body);
			return;
		}
		app.exitSessionOf(s, body);
		void tick().then(() => {
			if (app.insert !== null || !el.isConnected) return;
			el.scrollBy({ top: intent.dir * el.clientHeight * 0.9, behavior: 'instant' });
			openAtPoint(intent.x, intent.y);
		});
	}

	function bodyMenu(e: MouseEvent) {
		const t = targetEl(e);
		// ⇧ right-click opens the browser's menu, for its spelling fixes
		if (t?.closest('.blk')) {
			if (e.shiftKey || !blockEditor) return;
			e.preventDefault();
			app.formatMenu = { x: e.clientX, y: e.clientY };
			return;
		}
		const stop = !t || t.closest('a, button, input, .blk') ? null : clickedStop(t);
		if (stop === null) return;
		const sel = selectedStops();
		const covered = sel !== null && stop >= sel[0] && stop <= sel[1];
		const [from, to] = covered ? sel : [stop, stop];
		const first = targets[from];
		const last = targets[to];
		if (!first || !last) return;
		e.preventDefault();
		app.openLineMenu(pane, first.line, last.line, e.clientX, e.clientY, covered);
	}

	function selectedStops(): [number, number] | null {
		const sel = document.getSelection();
		if (!bodyEl || !sel || sel.isCollapsed) return null;
		const r = sel.getRangeAt(0);
		let lo = Infinity;
		let hi = -1;
		for (const el of bodyEl.querySelectorAll<HTMLElement>('[data-stop]')) {
			if (!r.intersectsNode(el)) continue;
			// a triple-click selection ends at the next block's first character
			const part = document.createRange();
			part.selectNodeContents(el);
			if (r.compareBoundaryPoints(Range.START_TO_START, part) > 0)
				part.setStart(r.startContainer, r.startOffset);
			if (r.compareBoundaryPoints(Range.END_TO_END, part) < 0)
				part.setEnd(r.endContainer, r.endOffset);
			if (!part.toString()) continue;
			const n = Number(el.dataset.stop);
			lo = Math.min(lo, n);
			hi = Math.max(hi, n);
		}
		return hi < 0 ? null : [lo, hi];
	}

	/** The selection's source lines, or null unless it has all the text of its
	    first and last stops and no shut fold hides a line between them. A part
	    of a block has no exact source; the cut can split a mark. */
	function selectedSource(): string | null {
		const stops = selectedStops();
		const r = document.getSelection()?.getRangeAt(0);
		if (!stops || !r || !bodyEl) return null;
		const host = bodyEl;
		const whole = (n: number) => {
			const el = host.querySelector(`[data-stop="${n}"]`) ?? host;
			const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
			const texts: Text[] = [];
			for (let t = walk.nextNode(); t; t = walk.nextNode())
				if (t instanceof Text && t.data.trim() && !t.parentElement?.closest('button'))
					texts.push(t);
			const first = texts[0];
			const last = texts.at(-1);
			if (!first || !last) return true;
			return (
				r.comparePoint(first, first.data.search(/\S/)) === 0 &&
				r.comparePoint(last, last.data.trimEnd().length) === 0
			);
		};
		const [lo, hi] = stops;
		const shut = targets
			.slice(lo, hi + 1)
			.some((t) => t.foldLine !== null && closed.includes(t.foldLine));
		const from = targets[lo]?.line;
		const to = targets[hi]?.lend;
		if (shut || from === undefined || to === undefined || !whole(lo) || !whole(hi)) return null;
		const body = picture ? picture.body : (note?.body ?? '');
		return body
			.split('\n')
			.slice(from, to + 1)
			.join('\n');
	}

	$effect(() => {
		const host = bodyEl;
		if (!host) return;
		const stopAt = (line: number) => {
			const i = targets.findIndex((t) => t.line <= line && line <= t.lend);
			const el = host.querySelector<HTMLElement>(`[data-stop="${i}"]`);
			return el ? { el, line: targets[i]!.line, lend: targets[i]!.lend } : null;
		};
		const stopOf: StopOf = (n) => {
			const el = (n instanceof Element ? n : n.parentElement)?.closest<HTMLElement>('[data-stop]');
			const t = el && host.contains(el) ? targets[Number(el.dataset.stop)] : undefined;
			return el && t ? { el, line: t.line, lend: t.lend } : null;
		};
		const body = () => (picture ? picture.body : (note?.body ?? ''));
		return drawNote(pane, { host, body, stopOf, stopAt });
	});

	let clickedHeight = 0;

	function editAt(el: HTMLElement, target: CursorTarget, x: number, y: number) {
		if (!note) return;
		const point = pointSource(el, target, x, y, note.body);
		let at = point.at;
		const r = el.getBoundingClientRect();
		clickedHeight = r.height;
		// a caret on a fence line breaks the fence with the first typed character
		const code = blocks.find((b) => b.kind === 'codeblock' && b.line === target.line);
		if (code?.kind === 'codeblock' && (code.lend - code.line > 1 || code.text !== '')) {
			const first = lineStart(note.body, code.line + 1);
			const last = lineEnd(note.body, code.line + code.text.split('\n').length);
			if (point.prefix === undefined || at < first || at > last)
				at = y < r.top + r.height / 2 ? first : last;
		}
		app.editBlock(pane, target.line, at);
	}

	/** The source offset in `body` of the point `x`, `y` in stop `el`, and the
	    drawn text before it, undefined off a text node. */
	function pointSource(el: HTMLElement, target: CursorTarget, x: number, y: number, body: string) {
		const c = caretAt(x, y);
		const prefix =
			c?.node.nodeType === Node.TEXT_NODE
				? renderedPrefix(el, c.node, c.offset, chrome)
				: undefined;
		const justify = isJustified(el, chrome);
		return { at: tapPos(body, target.line, prefix?.length ?? 0, target.lend, justify), prefix };
	}

	/** Closes the open block and selects from its editor's fixed end to the
	    point `x`, `y` in stop `el`. */
	function leaveTo(el: HTMLElement, target: CursorTarget, x: number, y: number): boolean {
		if (!blockEditor) return false;
		const drawnBody = picture ? picture.body : (note?.body ?? '');
		const { at } = pointSource(el, target, x, y, drawnBody);
		return app.shiftPress(pane, drawnBody, at, blockEditor);
	}

	/* `mousedown`, before the press moves focus out of the editor and ends its
	   session without the selection's fixed end. */
	function bodyShiftPress(e: MouseEvent) {
		const t = targetEl(e);
		const stop = t === null || t.closest('a, button, input, .blk') ? null : clickedStop(t);
		const target = stop === null ? undefined : targets[stop];
		const el = t === null ? null : stopElement(t);
		const shift = e.shiftKey && e.button === 0 && !vim;
		if (shift && target && el && leaveTo(el, target, e.clientX, e.clientY)) e.preventDefault();
	}

	/** The editor commits on blur, so a click that dismisses it has already put
	    the app back in READER by the time `click` fires. Sampled at pointerdown,
	    or leaving the editor would open the menu as well. */
	let pressedInEditor = false;

	/* Always blur; keys.ts reads j/k/Enter at the document, and a mouse focus
	   here doesn't draw a ring to show where they went. */
	function titleClick(e: WithTarget<MouseEvent, HTMLSpanElement>) {
		e.currentTarget.blur();
		const selecting = e.detail > 1 || document.getSelection()?.isCollapsed === false;
		const rename =
			e.detail === 2 && !vim && note !== undefined && note.titled !== false && notes.owns(note);
		if (selecting) app.noteMenu?.close();
		if (rename) app.chooseTitle(pane, fieldTitle(note));
		// A draft's label is where its title goes, so leaving the editor for it
		// opens the field.
		else if (!selecting && (!pressedInEditor || note?.titled === false)) openTitle();
	}

	function titleKeydown(e: WithTarget<KeyboardEvent, HTMLSpanElement>) {
		if (e.key !== 'Enter' && e.key !== ' ') return;
		e.preventDefault();
		e.stopPropagation();
		e.currentTarget.blur();
		openTitle();
	}

	/** Without vim the title is the menu's only trigger, so a draft opens the
	    menu under its title field. */
	function openTitle() {
		if (note?.titled === false) {
			app.focusPane(pane);
			app.retitle(pane, note);
			app.toggleNoteMenu(pane, false);
		} else app.toggleNoteMenu(pane);
	}

	/** Has its own handle because closing the pane releases `liveDoc`, and the
	    title must still be written. */
	let owedTitle: { typing: string; commit: boolean; handle: NoteDocHandle } | null = null;

	function typeTitle(typed: string) {
		const given = takeFieldTitle(titleEl, typed);
		app.giveTitle(pane, given);
		taken?.typed();
		if (writeTyping(pane.id, given)) return;
		if (owedTitle) {
			owedTitle.typing = given;
			owedTitle.commit = false;
			return;
		}
		const owed = (owedTitle = { typing: given, commit: false, handle: acquireDoc(pane.id) });
		void owed.handle.whenReady.then(() => {
			writeTyping(pane.id, owed.typing);
			if (owed.commit) commitTitle(pane.id);
			owed.handle.release();
			owedTitle = null;
		});
	}

	/** An empty draft existed only for its title, so it's deleted once the page opens. */
	function openHeld(holder: Taken) {
		const id = pane.id;
		const synced = taken?.synced ?? false;
		void openHolder(holder, id).then((page) => {
			app.openNote(page.id);
			const n = notes.byId(id);
			if (n && emptyDraft(n) && givesWay(id, holder, page, synced)) app.deleteNote(id);
		}, surfaceError("couldn't open the page"));
	}

	function linkHeld(holder: Taken) {
		if (!note) return;
		const own = note.titled !== false && note.title.toLowerCase() !== holder.title.toLowerCase();
		linkInstead(pane.id, holder.title, own ? note.title : null);
		taken?.typed();
		app.giveTitle(pane, undefined);
	}

	/** A deleted note's doc must not take a write; its socket would reconnect
	    with the create intent. False when the typed title stays in its field. */
	function commitField(): boolean {
		// A closed pane's field blurs after its deriveds stop, so `note` can be a deleted note.
		if (!notes.byId(pane.id)) return true;
		const typing = owedTitle?.typing ?? typingHere(pane.id);
		if (typing !== null && taken?.bars(typing)) return false;
		if (owedTitle) owedTitle.commit = true;
		else commitTitle(pane.id);
		return true;
	}

	$effect(() => {
		const hide = () => {
			if (pane.given !== undefined) commitField();
		};
		window.addEventListener('pagehide', hide);
		return () => window.removeEventListener('pagehide', hide);
	});

	let titleFocused = $state(false);
	// Without vim the title span is the note menu's only trigger, and a draft's
	// header shows its label, so a written skeleton reverts once left.
	$effect(() => {
		const open = pane.given !== undefined;
		const written = !!pane.given?.trim() || !!note?.body.trim();
		if (open && written && !titleFocused && !pane.focusTitle) {
			if (commitField()) app.giveTitle(pane, undefined);
		}
	});

	// A stale request would steal focus from the body the next time the field
	// mounts, so clear it here even when the field is already up.
	$effect(() => {
		if (pane.focusTitle && titleEl) untrack(() => focusField(titleEl!, true));
	});

	/** Remounting a written skeleton must not steal focus. */
	function focusBlank(node: HTMLInputElement) {
		focusField(node, pane.focusTitle !== undefined || (pane.given === '' && note?.body === ''));
	}

	function focusField(node: HTMLInputElement, asked: boolean) {
		const select = pane.focusTitle === 'select';
		delete pane.focusTitle;
		if (app.focused() !== pane || !(asked || titleFocused)) return;
		node.focus();
		node.value = pane.given ?? '';
		node.setSelectionRange(select ? 0 : node.value.length, node.value.length);
	}

	/** Only typing writes `meta.typing`, so leaving an untouched suggestion
	    commits nothing. */
	function titleFieldKeydown(e: WithTarget<KeyboardEvent, HTMLInputElement>) {
		if (e.key !== 'Enter' && !isEscChord(e)) return;
		e.preventDefault();
		e.stopPropagation();
		if (e.key === 'Enter' && pane.suggested !== undefined && pane.given === pane.suggested)
			typeTitle(pane.given);
		app.noteMenu?.close();
		e.currentTarget.blur();
		if (e.key !== 'Enter' || note?.body.trim()) return;
		if (vim) app.enterInsert('i');
		else app.editBlock(pane, 0, 0);
	}

	function isClosed(it: ListItem): boolean {
		return it.foldLine !== null && closed.includes(it.foldLine);
	}

	/** Takes the focus at once, not when the chunk loads, or every key typed during
	    the load is lost. A key typed into anything but a field is lost too. If
	    the page unloads before `drop`, `save` runs, or the field's text is
	    lost with it. */
	function earlyField(host: HTMLElement, label: string, save: () => void) {
		const field = host.appendChild(document.createElement('textarea'));
		field.ariaLabel = label;
		field.spellcheck = prefs.spellcheck === 'on';
		field.autocapitalize = 'off';
		field.setAttribute('autocorrect', 'off');
		// its text goes in whole at the editor's caret, so a click must not move
		// the field's caret into it
		field.onmousedown = (e) => e.preventDefault();
		const hide = () => {
			if (field.value) save();
		};
		window.addEventListener('pagehide', hide);
		field.focus();
		const drop = () => {
			window.removeEventListener('pagehide', hide);
			field.remove();
		};
		return { field, drop };
	}

	const pasteTarget = { note: () => pane.id, inserted: () => app.storeBufferNow(pane) };

	/* Every exit goes through exitEditorOf, so a blur after a query pane's session
	   opened can't commit this body into it. */
	function initEditor(node: HTMLElement) {
		const session = app.insert;
		// The editor performs the edit of `o`/`O`/`c` as the session's first change,
		// on the body before it, so `u` can undo it.
		const seed = session?.on === 'note' ? session.seed : undefined;
		const doc = seed?.doc ?? note?.body ?? '';
		const caret = session?.caret ?? 0;
		let gone = false;
		const { field: early, drop } = earlyField(node, 'edit note', () =>
			app.exitEditorOf(pane, read())
		);
		const opened = (session?.on === 'note' ? session.repeat?.spliced : undefined) ?? doc;
		const read = () => opened.slice(0, caret) + early.value + opened.slice(caret);
		app.lendBuffer(pane, read, { early: true });
		loadEditor()
			.then(({ mountEditor }) => {
				if (gone) return;
				const typed = early.value;
				drop();
				// Without a collab target the buffer commits whole at exit, and the
				// server merges it into the same doc.
				const collab = collabTargetOf(liveDoc?.live) ?? undefined;
				const live = collab?.text.toString() ?? doc;
				// The seed and the caret were computed against the body at keypress,
				// and a peer's edit during the chunk load makes them stale.
				let edit = seed?.edit;
				let at = caret;
				if (live !== doc) {
					const d = diffSplice(doc, live);
					const end = d.at + d.del;
					const map = (p: number) => (p <= d.at ? p : Math.max(p, end) + d.insert.length - d.del);
					const from = edit?.from ?? caret;
					const cut = edit !== undefined && d.at < edit.to && end > from;
					at = map(from) + (cut ? 0 : caret - from);
					edit = edit && !cut ? { ...edit, from: map(from), to: map(edit.to) } : undefined;
				}
				if (collab) app.beginVisit(pane);
				editor = mountEditor(node, {
					doc: live,
					caret: at,
					seed: edit,
					typed,
					collab,
					completions: { notes: () => notes.all, self: pane.id },
					ink: linkInk,
					paste: pasteTarget,
					spellcheck: prefs.spellcheck === 'on',
					// a mode change racing the teardown must not leave the app outside READER
					onMode: (m) => {
						if (!gone) app.mode = m;
					},
					onExit: (body) => {
						if (note) app.exitEditorOf(pane, body);
					}
				});
				app.lendBuffer(pane, editor.buffer, {
					bound: collab !== undefined,
					seeded: edit !== undefined
				});
			})
			.catch((err: unknown) => {
				recordError('editor failed to load', err);
				if (!gone) app.exitEditorOf(pane, early.value ? read() : null);
			});
		return {
			destroy: () => {
				gone = true;
				drop();
				editor?.destroy();
				editor = null;
			}
		};
	}

	/* READER's document-level handler must not also get these keys. Until the
	   chunk loads, nothing else handles Esc, and Tab would move the focus out of
	   the field. */
	function editorKeydown(e: KeyboardEvent) {
		if (!vim && isOverlayChord(e) && !e.defaultPrevented) return;
		e.stopPropagation();
		if (editor || blockEditor) return;
		if (e.key === 'Tab') e.preventDefault();
		if (!isEscChord(e) && !(editing && e.ctrlKey && e.key === '[')) return;
		e.preventDefault();
		app.exitEditorOf(pane, session?.buffer?.() ?? null);
	}

	/** Null until the block editor chunk loads, and again once its session ends. */
	let blockEditor: BlockEditorHandle | null = null;

	/* Exits and intents use the session captured here, so a host torn down after
	   the next session opened on this pane can't end that one. */
	function initBlockEditor(node: HTMLElement, para: boolean) {
		const s = session;
		const b = s?.block;
		if (!s || !b) return;
		let gone = false;
		const { field: early, drop } = earlyField(node, 'edit block', () =>
			app.exitSessionOf(s, read())
		);
		// so nothing moves under the next click
		early.style.height = `${clickedHeight}px`;
		clickedHeight = 0;
		// a new block has no lines in the body yet; it opens at the end of the block above
		const { from, to, prefix } = b.apart
			? { from: s.caret, to: s.caret, prefix: 0 }
			: blockBounds(s.body, b);
		// read() must match the editor's buffer() once it mounts with `typed`.
		const opened = b.apart ? setApart(s.body, b.line) : s.body;
		const at = b.apart ? lineStart(opened, b.line) : Math.max(from + prefix, Math.min(s.caret, to));
		const read = () => {
			const typed = prefix ? early.value.replaceAll('\n', ' ') : early.value;
			return typed ? opened.slice(0, at) + typed + opened.slice(at) : s.body;
		};
		app.lendBuffer(pane, read, { early: true });
		early.onblur = () => {
			if (note && document.hasFocus()) app.exitSessionOf(s, read());
		};
		// A paste into the empty field goes to the editor's paste at mount,
		// and its plain text stays in the field in case the editor never loads.
		let held: { data: DataTransfer; text: string } | null = null;
		early.onpaste = (e) => {
			const text = e.clipboardData?.getData('text/plain');
			if (!e.clipboardData || !text || early.value) return;
			e.preventDefault();
			const data = new DataTransfer();
			for (const t of e.clipboardData.types)
				if (t !== 'Files') data.setData(t, e.clipboardData.getData(t));
			held = { data, text };
			early.value = text;
		};
		const load = para && prefs.justify !== 'off' ? loadParaEditor() : loadBlockEditor();
		load
			.then((mod) => {
				if (gone) return;
				const collab = collabTargetOf(liveDoc?.live) ?? undefined;
				const text = collab ? collab.text.toString() : s.body;
				// the block's lines were read off `s.body`; a peer's edit to the doc
				// may move them, and the editor would open on the wrong block
				if (text !== s.body) {
					app.exitSessionOf(s, read());
					return;
				}
				early.onblur = null;
				const pasted = held && early.value.startsWith(held.text) ? held : null;
				const typed = early.value.slice(pasted?.text.length ?? 0);
				drop();
				const common = {
					doc: text,
					collab,
					from,
					to,
					caret: b.enter ?? s.caret,
					anchor: b.anchor,
					then: b.then,
					pasted: pasted?.data,
					typed,
					completions: { notes: () => notes.all, self: pane.id },
					ink: linkInk,
					paste: pasteTarget,
					spellcheck: prefs.spellcheck === 'on',
					onExit: (body: string, at: number) => {
						if (!note) return;
						const last = app.insert === s && !b.blank;
						app.exitSessionOf(s, body);
						// after the write, whose line map would move it
						if (last) pane.lastBlock = { line: b.line, at };
					},
					onRange: (line: number, lend: number, blank?: boolean) =>
						app.setBlockRange(s, line, lend, blank),
					onIntent: (intent: BlockIntent, body: string) =>
						intent.kind === 'page' ? page(s, intent, body) : app.blockIntent(s, intent, body)
				};
				blockEditor =
					'mountParaEditor' in mod
						? mod.mountParaEditor(node, {
								...common,
								measure: measurerOf(node),
								hyphenate: prefs.justify === 'kp-hyphen' ? kpHyphen.get() : null,
								breaks: prefs.breaks === 'on'
							})
						: mod.mountBlockEditor(node, {
								...common,
								prefix,
								item: prefix > 0,
								apart: b.apart,
								live: () => note !== undefined
							});
				app.lendBuffer(pane, blockEditor.buffer, {
					editor: { formats: blockEditor.formats, format: blockEditor.format },
					bound: collab !== undefined,
					range: blockEditor.range
				});
			})
			.catch((err: unknown) => {
				recordError('editor failed to load', err);
				if (!gone) app.exitSessionOf(s, read());
			});
		return {
			destroy: () => {
				gone = true;
				drop();
				blockEditor?.destroy();
				blockEditor = null;
			}
		};
	}

	function jumpFn(attr: FootnoteEnd, label: string) {
		strayed = true;
		jumpFootnote(bodyEl, attr, label, { flash: true });
	}

	const tagRowActive = $derived(app.mode === 'reader' && app.tagRow?.pane === pane);
	const tagSel = $derived(
		tagRowActive && app.tagRow ? Math.min(app.tagRow.sel, note?.tags.length ?? 0) : -1
	);
	const tagEdit = $derived(app.tagRow?.pane === pane ? app.tagRow.edit : null);

	// No row action may happen off screen. The reads come before the `if`, or
	// they'd drop out of the dependencies.
	$effect(() => {
		const active = tagRowActive || tagEdit !== null;
		void app.tagRow?.sel;
		void note?.tags;
		if (active) bodyEl?.querySelector('.tagrow')?.scrollIntoView({ block: 'nearest' });
	});

	let tagText = $state('');
	/** Suggestion cursor; -1 = none, so Enter commits the typed text. */
	let acIdx = $state(-1);
	/** Rebuilt only when the corpus changes, not on each keystroke. */
	const allTagCounts = $derived(tagEdit ? tagCounts(notes.all) : []);
	const tagAc = $derived(tagSuggestions(allTagCounts, note?.tags ?? [], tagText).slice(0, 6));

	function initTagInput(node: HTMLInputElement) {
		tagText = tagEdit && !tagEdit.adding ? (tagEdit.tag ?? '') : '';
		acIdx = -1;
		node.focus();
		node.setSelectionRange(node.value.length, node.value.length);
		// lend the row the live text, so close() can commit a chip whose
		// input is unmounted before its blur fires (focus left the pane)
		const row = app.tagRow;
		if (row) row.buffer = () => node.value;
		return {
			destroy: () => {
				if (row) row.buffer = null;
			}
		};
	}

	function tagKeydown(e: WithTarget<KeyboardEvent, HTMLInputElement>) {
		if (!isOverlayChord(e)) e.stopPropagation();
		const input = e.currentTarget;
		if (e.key === 'Enter' || isEscChord(e)) {
			e.preventDefault();
			app.tagRow?.commitInput(acIdx >= 0 ? (tagAc[acIdx]?.tag ?? input.value) : input.value);
		} else if ((e.ctrlKey && (e.key === 'n' || e.key === 'j')) || e.key === 'ArrowDown') {
			e.preventDefault();
			acIdx = Math.min(acIdx + 1, tagAc.length - 1);
		} else if ((e.ctrlKey && (e.key === 'p' || e.key === 'k')) || e.key === 'ArrowUp') {
			e.preventDefault();
			acIdx = Math.max(acIdx - 1, -1);
		} else if (e.key === 'Tab' && tagAc.length) {
			e.preventDefault();
			// any store change can shrink the list under the cursor
			const pick = tagAc[Math.max(acIdx, 0)]?.tag ?? tagAc[0]!.tag;
			tagText = pick;
			acIdx = -1;
		}
	}

	/* A window or tab switch, where document.hasFocus() is false, must not end the edit. */
	function tagBlur(e: WithTarget<FocusEvent, HTMLInputElement>) {
		if (!document.hasFocus()) return;
		app.tagRow?.commitInput(e.currentTarget.value);
	}
</script>

{#snippet inlineToks(toks: Inline[])}
	{#each toks as t, i (i)}{#if t.kind === 'text'}{#if t.text.includes('\n')}{#each t.text.split('\n') as piece, k (k)}{#if k}<br
						/>{/if}{piece}{/each}{:else}{t.text}{/if}{:else if t.kind === 'code'}<code
				>{t.text}</code
			>{:else if t.kind === 'strong'}<strong>{@render inlineToks(t.children)}</strong
			>{:else if t.kind === 'em'}<em>{@render inlineToks(t.children)}</em
			>{:else if t.kind === 'del'}<del>{@render inlineToks(t.children)}</del
			><!-- eslint-disable svelte/no-navigation-without-resolve -- external URL, opens in a new tab -->{:else if t.kind === 'extlink'}<a
				href={t.href}
				class="extlink"
				class:kp-cont={t.cont}
				target="_blank"
				rel="noopener noreferrer">{t.text}</a
			><!-- eslint-enable svelte/no-navigation-without-resolve -->{:else if t.kind === 'fnref'}<sup
				class="fnref"
				><button type="button" data-fnref={t.label} onclick={() => jumpFn('fndef', t.label)}
					>{t.label}</button
				></sup
			>{:else}{@const link = notes.linkState(t.title)}{@const ink = inkOf(link)}<a
				href="#{t.title}"
				class="wikilink"
				class:kp-cont={t.cont}
				class:unresolved={link.kind === 'dangling'}
				class:author-ink={ink !== null}
				style:--author={ink}
				data-title={t.title}
				onpointerdown={(e) => press(e, t.title)}
				onclick={(e) => follow(e, t.title)}>{t.text ?? t.title}</a
			>{/if}{/each}
{/snippet}

{#snippet blockHost(para: boolean, head = false)}
	<div
		class="blk"
		class:head
		role="textbox"
		tabindex="-1"
		aria-label="edit block"
		data-edit-line={blockEdit?.line}
		use:initBlockEditor={para}
		onkeydown={editorKeydown}
	></div>
{/snippet}

{#snippet apartHost()}
	{#key blockEdit}
		{@render blockHost(false)}
	{/key}
{/snippet}

{#snippet listItems(items: ListItem[], depth: number)}
	{@const key = itemKey(items, depth)}
	<ul>
		{#each items as it (key(it.line))}
			<li
				class:parent={it.foldLine !== null}
				class:closed={isClosed(it)}
				class:ord={it.ord !== null}
				class:todo={it.todo !== null}
				class:blk-cur={cursorLine === it.line}
				class:settled={settleLine === it.line}
			>
				{#if it.mark !== null}<span class="ordmark">{ordLabel(it.mark, depth)}</span>{/if}
				{#if hostLine === it.line}
					{#key blockEdit}
						{@render blockHost(false)}
					{/key}
				{:else}
					<span class="lt" data-stop={stopOf.get(it.line)} data-line={it.line}
						>{#if it.todo !== null}<span class="cb" class:checked={it.todo} aria-hidden="true"
								>{#if it.todo}<CheckGlyph />{/if}</span
							>{/if}<span class="ltx" class:done={it.todo === true}
							>{@render inlineToks(it.inline)}</span
						></span
					>
					{#if it.foldLine !== null}
						{@const c = foldCounts(it.children)}
						{@const face = c.tasks ? `${c.done}/${c.tasks}` : `${it.children.length}`}
						<button
							type="button"
							class="foldcount"
							class:alldone={c.tasks > 0 && c.done === c.tasks}
							aria-label="{isClosed(it) ? 'unfold' : 'fold'} {face} {c.tasks
								? 'tasks done'
								: 'children'}"
							onclick={() => app.toggleFold(pane, it.foldLine!)}>{face}</button
						>
					{/if}
				{/if}
				{#if it.children.length && !isClosed(it)}
					{@render listItems(it.children, depth + 1)}
				{/if}
			</li>
		{/each}
	</ul>
{/snippet}

{#snippet tagInput()}
	<span class="tagwrap">
		<input
			class="tagin"
			spellcheck="false"
			autocapitalize="none"
			autocomplete="off"
			aria-label="tag"
			size={Math.max(4, tagText.length + 1)}
			value={tagText}
			use:initTagInput
			oninput={(e) => {
				acIdx = -1;
				tagText = keepChars(e.currentTarget, typedTag);
			}}
			onkeydown={tagKeydown}
			onblur={tagBlur}
		/>
		{#if tagAc.length}
			<div class="ac" role="listbox" aria-label="tag suggestions">
				{#each tagAc as s, i (s.tag)}
					<button
						type="button"
						class="acrow"
						class:sel={i === acIdx}
						role="option"
						aria-selected={i === acIdx}
						onmousedown={(e) => e.preventDefault()}
						onclick={() => app.tagRow?.commitInput(s.tag)}
					>
						<span>{s.tag}</span><span class="n">{s.n}</span>
					</button>
				{/each}
			</div>
		{/if}
	</span>
{/snippet}

{#if note}
	<header class:closable={!vim}>
		<Crest
			seed={note.id}
			title={pane.given ?? note.title}
			body={note.body}
			created={mintedAt(note.id)}
			author={authorOf(note)}
			width={width - PANE_BORDER}
		>
			{#snippet sizer()}<span class="title"
					>{pane.given === undefined ? note.title : pane.given || 'title'}</span
				>{/snippet}
		</Crest>
		{#if pane.given !== undefined}
			<input
				class="title"
				use:focusBlank
				bind:this={titleEl}
				bind:value={() => pane.given ?? '', typeTitle}
				onkeydown={titleFieldKeydown}
				onfocus={() => (titleFocused = true)}
				onblur={() => {
					titleFocused = false;
					commitField();
				}}
				placeholder="title"
				spellcheck="false"
				aria-label="title"
			/>
		{:else}
			<span
				class="title"
				role="button"
				tabindex="0"
				aria-haspopup="menu"
				aria-expanded={menuOpen}
				onpointerdown={() => (pressedInEditor = app.mode !== 'reader')}
				onclick={titleClick}
				class:draft-label={note.titled === false}
				onkeydown={titleKeydown}>{note.title}</span
			>
		{/if}
		<HereNow here={together?.here ?? []} />
		{#if together?.following}
			<div class="follow-rule"></div>
		{/if}
		{#if !vim}
			<PaneClose onclick={() => app.closePaneOf(pane)} />
		{/if}
	</header>
	<!-- only the owner may retitle, so only the owner is told -->
	{#if taken?.holder && notes.owns(note)}
		{@const holder = taken.holder}
		<div class="taken-row">
			<TakenLine
				{holder}
				lasting={!taken.moment}
				canLink={note.body.trim() !== ''}
				onopen={() => openHeld(holder)}
				onlink={() => linkHeld(holder)}
				onchoose={() => app.chooseTitle(pane, pane.given ?? holder.title)}
			/>
		</div>
	{/if}
	{#if menuOpen && app.noteMenu}
		{@const m = app.noteMenu}
		<div class="menu menu-card" role="menu" aria-label="note actions">
			<!-- No :hover wash beside `.sel`, since Enter fires `m.cur`. pointermove,
			     not pointerenter, which fires on the row under a menu that opens under
			     the pointer. The mousedown cancel keeps an open title field focused. -->
			{#each m.items as it, i (it.id)}
				<button
					type="button"
					role="menuitem"
					class="item"
					class:sel={i === m.cur}
					class:armed={it.id === 'delete' && m.armed}
					onpointermove={() => (m.cur = i)}
					onmousedown={(e) => e.preventDefault()}
					onclick={() => m.activate(i)}>{it.label}</button
				>
			{/each}
		</div>
	{/if}
	{#if editing}
		<div
			class="raw"
			role="textbox"
			tabindex="-1"
			aria-label="edit note"
			use:initEditor
			onkeydown={editorKeydown}
		></div>
	{:else}
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions, a11y_no_noninteractive_tabindex -->
		<!-- with Vim keys the keyboard reaches any stop by j/k, and without them by
		     Enter and the block editor's arrows; this is a mouse-only affordance -->
		<div
			class="body"
			data-note={note.id}
			tabindex={vim ? undefined : -1}
			class:writable={!vim}
			class:barred={prefs.formatBarOn}
			bind:this={bodyEl}
			style:--measure="{width - BODY_PAD_X}px"
			onclick={bodyClick}
			ondrop={bodyDrop}
			oncontextmenu={bodyMenu}
			onwheel={() => (strayed = true)}
			onpointerdown={bodyPress}
			onmousedown={bodyShiftPress}
		>
			<p class="kp-probe" aria-hidden="true" bind:this={kpProbe} bind:clientWidth={kpWidth}>
				<span>x</span><strong>x</strong><em>x</em><code>x</code><sup class="fnref"
					><button type="button" tabindex="-1">1</button></sup
				>
			</p>
			<div class="tagrow">
				<div class="chips" role="group" aria-label="tags">
					{#each note.tags as tag, i (tag)}
						{#if tagEdit?.adding && tagEdit.at === i}
							{@render tagInput()}
						{/if}
						{#if tagEdit && !tagEdit.adding && tagEdit.at === i}
							{@render tagInput()}
						{:else}
							<button
								type="button"
								class="slip tag"
								class:cur={tagSel === i && !tagEdit}
								onclick={() => app.followTag(pane, tag)}
								oncontextmenu={(e) => {
									e.preventDefault();
									app.editTagChip(pane, i);
								}}>{tag}</button
							>
						{/if}
					{/each}
					{#if tagEdit?.adding && tagEdit.at >= note.tags.length}
						{@render tagInput()}
					{/if}
					{#if !tagEdit}
						<button
							type="button"
							class="slip tag ghost"
							class:rest={!tagRowActive}
							class:cur={tagSel >= note.tags.length}
							aria-label="add tag"
							onclick={() =>
								tagRowActive ? app.tagRow?.openInput('A') : app.editTagChip(pane, note.tags.length)}
							>+</button
						>
					{/if}
				</div>
				<div class="end">
					<ReadersMark {note} open={readersOpen} onclick={() => app.toggleReaders(pane)} />
					<!-- Outside the mark's owner test, because an open card has the keyboard
					     and must stay drawn and closable whatever the note's row becomes. -->
					{#if readersOpen}
						<div class="readers-card menu-card" role="dialog" aria-label="who can read this">
							{#key note.id}
								<Readers
									{note}
									asks={() => liveDoc?.live?.meta.get('title')}
									onexit={() => app.readersCard?.close()}
								/>
							{/key}
						</div>
					{/if}
					<!-- the two cards open at one place, so MetaCard stays closed while
					     the readers card is open -->
					<span
						class="stamp"
						role="group"
						onpointerenter={() => (metaOpen = true)}
						onpointerleave={() => (metaOpen = false)}
					>
						<Dateline {note} />
						{#if metaOpen && !readersOpen}{#key note.id}<MetaCard {note} />{/key}{/if}
					</span>
				</div>
			</div>
			{#if blocks.length === 0 && hostLine === 0}
				{#key blockEdit}
					{@render blockHost(false)}
				{/key}
			{:else if blocks.length === 0 && !vim && pane.given === undefined}
				<p class="blank">Click to write.</p>
			{/if}
			{#each blocks as block, bi (blockKey(bi))}
				{#if bi === apart.at && apart.item < 0}
					{@render apartHost()}
				{/if}
				{#if block.kind === 'list'}
					{#if bi === apart.at && apart.item > 0}
						{@render listItems(block.items.slice(0, apart.item), 0)}
						{@render apartHost()}
						{@render listItems(block.items.slice(apart.item), 0)}
					{:else}
						{@render listItems(block.items, 0)}
					{/if}
					{#if bi === fleuron}
						<p class="colophon" aria-hidden="true">
							<span class="fleuron" style:--hue={color.hue}>❧</span>
						</p>
					{/if}
				{:else if hostLine === block.line}
					<!-- a session that reopens the same line requires a new host; the editor
					     closes over the session it mounted for -->
					{#key blockEdit}
						{@render blockHost(block.kind === 'p', block.kind === 'h')}
					{/key}
				{:else if block.kind === 'p'}
					{@const inline = drawn(block.inline)}
					{@const kp = kpLayout(inline, kpWidth, kpProbe)}
					<p
						class:blk-cur={cursorLine === block.line}
						class:settled={settleLine === block.line}
						data-stop={stopOf.get(block.line)}
						data-line={block.line}
						data-kp={kp ? '' : undefined}
					>
						{#if kp}{#each kp as line, li (li)}<span
									class="kp-line"
									data-hyphen={line.hyphen ?? undefined}
									data-nl={line.nl ? '' : undefined}
									style:word-spacing="{line.spacing.toFixed(3)}px"
									>{@render inlineToks(line.toks)}</span
								>{/each}{:else}{@render inlineToks(inline)}{/if}
					</p>
				{:else if block.kind === 'h'}
					<svelte:element
						this={`h${block.level}`}
						class:blk-cur={cursorLine === block.line}
						class:settled={settleLine === block.line}
						data-stop={stopOf.get(block.line)}
						data-line={block.line}>{@render inlineToks(block.inline)}</svelte:element
					>
				{:else if block.kind === 'quote'}
					<blockquote
						class:blk-cur={cursorLine === block.line}
						class:settled={settleLine === block.line}
						data-stop={stopOf.get(block.line)}
						data-line={block.line}
					>
						{@render inlineToks(drawn(block.inline))}
					</blockquote>
				{:else if block.kind === 'codeblock'}
					<pre
						class:blk-cur={cursorLine === block.line}
						class:settled={settleLine === block.line}
						data-stop={stopOf.get(block.line)}
						data-line={block.line}><code>{block.text}</code></pre>
				{:else if block.kind === 'hr'}
					<hr
						class:blk-cur={cursorLine === block.line}
						data-stop={stopOf.get(block.line)}
						data-line={block.line}
					/>
				{:else if block.kind === 'fndef'}
					<div
						class="fndef"
						class:blk-cur={cursorLine === block.line}
						class:settled={settleLine === block.line}
						data-stop={stopOf.get(block.line)}
						data-line={block.line}
						data-fndef={block.label}
					>
						<button
							type="button"
							class="fnlabel"
							aria-label="back to footnote reference {block.label}"
							onclick={() => jumpFn('fnref', block.label)}>{block.label}.</button
						>
						<span>{@render inlineToks(block.inline)}</span>
					</div>
				{:else if block.kind === 'image'}
					{#key block.name}
						<ImageBlock
							{block}
							note={pane.id}
							cur={cursorLine === block.line}
							attrs={{ 'data-stop': stopOf.get(block.line), 'data-line': block.line }}
						/>
					{/key}
				{:else}
					<div
						class="tablewrap"
						class:blk-cur={cursorLine === block.line}
						class:settled={settleLine === block.line}
						data-stop={stopOf.get(block.line)}
						data-line={block.line}
					>
						<table>
							<thead>
								<tr>
									{#each block.head as cell, c (c)}
										<th class:num={block.num[c]} data-align={block.align[c] ?? undefined}
											>{@render inlineToks(cell)}</th
										>
									{/each}
								</tr>
							</thead>
							<tbody>
								{#each block.rows as row, r (r)}
									<tr>
										{#each row as cell, c (c)}
											<td class:num={block.num[c]} data-align={block.align[c] ?? undefined}
												>{@render inlineToks(cell)}</td
											>
										{/each}
									</tr>
								{/each}
							</tbody>
						</table>
					</div>
				{/if}
			{/each}
			{#if apart.at === blocks.length}
				{@render apartHost()}
			{/if}
		</div>
		{#if bar}
			<FormatBar editor={session ? (session.editor ?? null) : selectionBar.editorOf(pane)} />
		{/if}
		{#if backlinks.length || stubBacklinks.length}
			<div class="backlinks">
				<h4>backlinks</h4>
				{#each backlinks as b (b.id)}
					{@const ink = pageInk(b)}
					<a
						href="#{b.title}"
						class="wikilink"
						class:draft-label={b.titled === false}
						class:author-ink={ink !== null}
						style:--author={ink}
						data-title={b.title}
						onclick={(e) => followBacklink(e, b)}>{b.title}</a
					>
				{/each}
				{#each stubBacklinks as b (b.id)}
					{@const ink = pageInk(b)}
					<a
						href="#{b.title}"
						class="wikilink"
						class:author-ink={ink !== null}
						style:--author={ink}
						data-title={b.title}
						onpointerdown={(e) => press(e, b.title)}
						onclick={(e) => follow(e, b.title)}>{b.title}</a
					>
				{/each}
			</div>
		{/if}
	{/if}
{/if}

<style>
	header {
		--teg-fade-paper: var(--surface);
		--teg-fade-lead: 20px;
		position: relative;
		overflow: hidden;
		flex: none;
		height: var(--barh);
		padding: 0 20px;
		border-bottom: 1px solid var(--hairline);
		display: flex;
		align-items: center;
		gap: 12px;
		white-space: nowrap;
	}
	/* the close button replaces the right padding */
	header.closable {
		padding-right: 0;
	}
	/* A span, because base.css gives every button `user-select: none`. On iOS the
	   callout is the only way to copy text that can't take a caret, so the title
	   keeps it against base.css's `role="button"` rules. */
	header .title {
		-webkit-touch-callout: default;
		position: relative;
		z-index: 2;
		font-family: var(--serif-t);
		font-weight: 600;
		font-size: calc(15.5px * var(--title-scale));
		overflow: hidden;
		text-overflow: ellipsis;
		flex: 0 1 auto;
		cursor: pointer;
	}
	header input.title {
		flex: 1 1 auto;
		min-width: 0;
		padding: 0;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--ink);
		cursor: text;
	}
	header input.title::placeholder {
		color: var(--muted);
	}
	.taken-row {
		flex: none;
		padding: 6px 20px 0;
	}
	header span.title:focus-visible {
		outline: 2px solid var(--electric);
		outline-offset: 2px;
		border-radius: var(--radius-sm);
	}
	header .follow-rule {
		position: absolute;
		top: 0;
		right: 0;
		left: 0;
		z-index: 3;
		height: 3px;
		background: var(--electric);
		pointer-events: none;
	}

	/* The card positions against `.pane`, so `left` must match the header's padding. */
	.menu {
		position: absolute;
		top: calc(var(--barh) + 5px);
		left: 20px;
		z-index: 5;
	}
	.menu .item.armed {
		color: var(--brass);
		font-style: italic;
	}

	.body .tagrow {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 0 0 14px;
	}
	/* the chips wrap inside their own box; a date that wrapped with them would
	   go to a second line and push the body down */
	.tagrow .chips {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.tagrow .end {
		position: relative;
		display: flex;
		flex: none;
		align-items: center;
		gap: 2px;
		margin-left: auto;
	}
	.readers-card {
		position: absolute;
		top: calc(100% + 6px);
		right: -4px;
		z-index: 5;
		width: min(calc(260px * var(--box-scale)), calc(var(--measure) + 8px));
		cursor: default;
	}
	.tagrow .stamp {
		position: relative;
		flex: none;
		margin: -3px -4px -3px 0;
		padding: 3px 4px;
		border-radius: var(--radius-sm);
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
		white-space: nowrap;
	}
	.tagrow .stamp:hover {
		background: color-mix(in srgb, var(--hairline) 45%, transparent);
	}
	.tag {
		font: 400 calc(12px * var(--ui-scale)) var(--mono);
		padding: 2px 10px;
		cursor: pointer;
		min-height: 0;
	}
	.tag.cur {
		background: var(--cursorbg);
	}
	/* An untagged note keeps its row bare until the pointer is over it. */
	.tagrow .ghost.rest:first-child {
		opacity: 0;
	}
	.tagrow:hover .ghost.rest:first-child,
	.tagrow .ghost.rest:first-child:focus-visible {
		opacity: 1;
	}
	.tagwrap {
		position: relative;
		display: inline-flex;
	}
	.tagin {
		font: 400 calc(12px * var(--ui-scale)) var(--mono);
		color: var(--ink);
		background: var(--surface);
		border: 1px solid var(--brass);
		border-radius: var(--radius-sm);
		padding: 2px 8px;
		outline: 0;
		min-height: 0;
		caret-color: var(--brass);
	}
	.ac {
		position: absolute;
		top: calc(100% + 5px);
		left: 0;
		z-index: 6;
		min-width: 168px;
		padding: 4px;
		display: flex;
		flex-direction: column;
		background: var(--surface);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		box-shadow: 0 5px 16px -7px var(--sheet-shadow);
	}
	.acrow {
		display: flex;
		justify-content: space-between;
		gap: 14px;
		font: 400 calc(12px * var(--ui-scale)) var(--mono);
		color: var(--ink);
		text-align: left;
		background: none;
		border: 0;
		border-radius: var(--radius-sm);
		padding: 3px 8px;
		cursor: pointer;
		min-height: 0;
	}
	.acrow:hover,
	.acrow.sel {
		background: var(--cursorbg);
	}
	.acrow .n {
		color: var(--muted);
		font-size: calc(11px * var(--ui-scale));
	}

	.body {
		/* the containing block of other people's carets */
		position: relative;
		flex: 1;
		/* --measure is the settled pane width, so the blocks are wider than the body
		   while .pane tweens. clip, or overflow-y: auto would draw a scrollbar. */
		overflow-x: clip;
		overflow-y: auto;
		overscroll-behavior: contain;
		/* keeps the cursor out of the band the modeline's corner cluster covers */
		scroll-padding-bottom: 32px;
		padding: 16px 22px 24px;
		font-family: var(--serif);
		/* Every prose size under .body must use --note-scale too, or the block
		   stops growing as one thing. */
		font-size: calc(14.5px * var(--note-scale));
		line-height: 1.62;
		outline: 0;
	}
	/* keeps the cursor out of the band the format bar covers */
	.body.barred {
		scroll-padding-bottom: var(--space-8);
		padding-bottom: var(--space-8);
	}
	@media (pointer: coarse) {
		.body.barred {
			scroll-padding-bottom: calc(
				14px * var(--box-scale) + var(--tap-target) + 20px + var(--safe-bottom)
			);
			padding-bottom: calc(14px * var(--box-scale) + var(--tap-target) + 20px + var(--safe-bottom));
		}
	}
	.body p {
		margin: 0 0 12px;
	}
	.body .blank {
		color: var(--muted);
		font-style: italic;
		cursor: text;
	}
	.body.writable {
		cursor: text;
	}
	.body.writable > :global(*) {
		cursor: auto;
	}
	/* invisible but laid out, for the justifier to measure */
	.body .kp-probe {
		visibility: hidden;
		height: 0;
		margin: 0;
		overflow: hidden;
	}
	.body code,
	.blk:global(.kp) :global(code) {
		font: 400 calc(12.5px * var(--note-scale)) var(--mono);
		background: color-mix(in srgb, var(--hairline) 40%, transparent);
		border-radius: var(--radius-sm);
	}
	.body code {
		padding: 1px 4px;
		/* break-word, not anywhere, so a code chip in a table cell still
		   widens its column instead of wrapping */
		overflow-wrap: break-word;
	}
	.body del,
	.blk:global(.kp) :global(:is(del, .kp-delim)) {
		color: var(--muted);
	}
	.cb {
		display: inline-block;
		width: 13px;
		height: 13px;
		border: 1px solid var(--muted);
		border-radius: var(--radius-sm);
		margin-right: 7px;
		color: var(--sage);
		vertical-align: -1px;
	}
	.cb :global(svg) {
		display: block;
		width: 9px;
		height: 9px;
		margin: 1px auto;
	}
	.cb.checked {
		background: var(--sage);
		border-color: var(--sage);
		color: var(--surface);
	}
	.body li.todo::before {
		content: none;
	}
	/* The box goes in the bullet's gutter, so a task's text starts at the item's
	   left edge. An ordered item's number is already in that gutter. */
	li.todo:not(.ord) > .lt > .cb {
		margin-left: -18px;
		margin-right: 5px;
	}
	.ltx.done {
		text-decoration: line-through;
		color: var(--muted);
	}
	.body h1,
	.body h2,
	.body h3,
	.body h4,
	.body h5,
	.body h6 {
		font-family: var(--serif-h);
		font-weight: 600;
		line-height: 1.3;
		margin: 18px 0 8px;
	}
	.body h1,
	.blk :global(.cm-h1) {
		font-size: calc(19px * var(--heading-scale));
	}
	.body h2,
	.blk :global(.cm-h2) {
		font-size: calc(17px * var(--heading-scale));
	}
	.body h3,
	.blk :global(.cm-h3) {
		font-size: calc(15.5px * var(--heading-scale));
	}
	.body h4,
	.body h5,
	.body h6,
	.blk :global(:is(.cm-h4, .cm-h5, .cm-h6)) {
		font-size: calc(14.5px * var(--heading-scale));
	}
	.body blockquote {
		margin: 0 0 12px;
		padding: 2px 0 2px 14px;
		border-left: 2px solid var(--hairline);
		color: var(--muted);
	}
	.body pre {
		margin: 0 0 12px;
		padding: 10px 12px;
		background: color-mix(in srgb, var(--hairline) 25%, transparent);
		border-radius: var(--radius-sm);
		overflow-x: auto;
		font: 400 calc(12.5px * var(--note-scale))/1.55 var(--mono);
	}
	.body pre code {
		background: none;
		padding: 0;
		font: inherit;
	}
	.body hr {
		border: 0;
		border-top: 1px solid var(--hairline);
		margin: 16px 0;
	}

	.colophon {
		user-select: none;
	}
	.fleuron {
		font: 400 1.2em var(--serif);
		color: light-dark(hsl(var(--hue) 50% 38%), hsl(var(--hue) 45% 55%));
	}
	a.wikilink {
		color: var(--sage);
		text-decoration: none;
		border-bottom: 1px solid color-mix(in srgb, var(--sage) 45%, transparent);
		cursor: pointer;
	}
	a.wikilink:hover {
		border-bottom-color: var(--sage);
	}
	a.wikilink.unresolved {
		color: var(--brass);
		border-bottom: 1px dotted var(--brass);
	}
	a.wikilink.author-ink {
		border-bottom-color: var(--author-rest);
	}
	a.wikilink.author-ink:hover {
		border-bottom-color: var(--author-full);
	}
	:global(a.wikilink.linkhl) {
		outline: 2px solid var(--electric);
		outline-offset: 1px;
		border-radius: var(--radius-sm);
	}

	a.extlink {
		color: var(--ink);
		text-decoration: none;
		border-bottom: 1px solid color-mix(in srgb, var(--ink) 35%, transparent);
		cursor: pointer;
	}
	a.extlink:hover {
		border-bottom-color: var(--ink);
	}

	sup.fnref {
		line-height: 0;
	}
	sup.fnref button {
		border: 0;
		background: none;
		padding: 0 1px;
		min-height: 0;
		font: 600 0.78em var(--mono);
		color: var(--sage);
		cursor: pointer;
	}
	sup.fnref button::before {
		content: '[';
	}
	sup.fnref button::after {
		content: ']';
	}
	.body .fndef {
		font-size: calc(13px * var(--note-scale));
		color: var(--muted);
		margin: 0 0 6px;
	}
	.body .fndef .fnlabel {
		border: 0;
		background: none;
		padding: 0 3px 0 0;
		min-height: 0;
		font: 600 calc(11px * var(--note-scale)) var(--mono);
		color: var(--sage);
		cursor: pointer;
	}
	@keyframes -global-fnflash {
		0% {
			background: color-mix(in srgb, var(--sage) 25%, transparent);
		}
		100% {
			background: transparent;
		}
	}
	:global(.fnflash) {
		animation: fnflash var(--duration-slow) var(--ease-out);
	}

	/* the rhythm between blocks is each renderer's, not the shared component's */
	.body > :global(.img-block) {
		margin: 0 0 12px;
	}

	/* :global because an image block's wrapper is ImageBlock.svelte's element,
	   with that file's scope class */
	.body > :global(.blk-cur) {
		background: var(--cursorbg);
		border-radius: var(--radius-sm);
		box-shadow:
			-6px 0 0 var(--cursorbg),
			6px 0 0 var(--cursorbg);
	}
	/* an hr has no height, so paint the cursor as a band around the line */
	.body > hr.blk-cur {
		box-shadow: 0 0 0 6px var(--cursorbg);
	}
	li.blk-cur > .lt {
		background: var(--cursorbg);
		border-radius: var(--radius-sm);
		box-shadow:
			-3px 0 0 var(--cursorbg),
			3px 0 0 var(--cursorbg);
	}

	.body ul {
		margin: 0 0 12px;
		padding-left: 20px;
		list-style: none;
	}
	.body ul ul {
		margin-bottom: 0;
	}
	.body li {
		position: relative;
		padding-left: 2px;
	}
	.body li::before {
		content: var(--bullet);
		position: absolute;
		left: -13px;
		color: var(--muted);
	}
	.body li.ord::before {
		content: none;
	}
	/* an item with no text must still be one line tall, or its marker overlaps the next item's */
	.lt::after {
		content: '\200b';
	}
	.body .ordmark {
		position: absolute;
		right: calc(100% - 2px);
		padding-right: 5px;
		/* the text's size, or the marker's line box puts its baseline above
		   the text's */
		font-size: inherit;
		color: var(--muted);
	}
	li.closed > .lt {
		font-style: italic;
		color: var(--muted);
	}
	.foldcount {
		font: 400 calc(10px * var(--ui-scale)) var(--mono);
		color: var(--muted);
		background: color-mix(in srgb, var(--hairline) 45%, transparent);
		border: 0;
		border-radius: var(--radius-sm);
		padding: 1px 7px;
		margin-left: 8px;
		vertical-align: 1px;
		cursor: pointer;
		min-height: 0;
		/* the chip's width stays in the line with Vim keys on or off */
		display: inline-block;
		visibility: hidden;
	}
	.foldcount.alldone {
		/* against the chip's tint, plain --sage is 4.45:1 in light mode; a trace of
		   ink brings it over 4.5:1 */
		color: color-mix(in srgb, var(--sage) 95%, var(--ink));
	}
	li.closed > .foldcount {
		visibility: visible;
	}
	li.parent:hover > .foldcount {
		visibility: visible;
	}
	/* modeless has no Tab to fold with, so the chip stays visible */
	:global(html[data-vim='off']) li.parent > .foldcount {
		visibility: visible;
	}

	/* The host keeps the block's measure and face, so only the wash changes. */
	.blk {
		--spread: 6px;
		margin: 0 0 12px;
		border-radius: var(--radius-sm);
		outline: 0;
		/* An animation that fills `forwards` keeps the color of the theme it ran under. */
		background: var(--cursorbg);
		box-shadow:
			calc(-1 * var(--spread)) 0 0 var(--cursorbg),
			var(--spread) 0 0 var(--cursorbg);
		animation: blk-lit var(--duration-fast) var(--ease-out);
	}
	li > .blk {
		--spread: 3px;
		margin: 0;
	}
	.blk.head {
		margin: 18px 0 8px;
	}
	/* By the line's class and not the host's; the line follows the marks as
	   they are typed, and the host keeps the kind it opened on. */
	.blk :global(.cm-h) {
		font-family: var(--serif-h);
		font-weight: 600;
		line-height: 1.3;
	}
	/* The highlighter sets a heading's spans in a heavier cut than the reader's. */
	.blk :global(.cm-h span) {
		font-weight: inherit;
	}
	/* CodeMirror sets these at the top of the text, which is above the line
	   box of a heading in a tall face, so the line grows. */
	.blk :global(.cm-h .cm-widgetBuffer) {
		vertical-align: middle;
	}
	.blk > :global(textarea) {
		display: block;
		width: 100%;
		height: 0;
		padding: 0;
		border: 0;
		opacity: 0;
		resize: none;
	}
	.blk:global(.kp) {
		position: relative;
		cursor: text;
		caret-color: var(--ink);
	}
	/* the editor measures a code span's spaces as glue that takes the line's
	   word-spacing, and its chip as no wider than its text */
	.blk:global(.kp) :global(code) {
		word-spacing: inherit;
	}
	.blk:global(.kp) :global(.kp-link) {
		border-bottom: 1px solid;
	}
	.blk:global(.kp) :global(.kp-url) {
		color: var(--sage);
	}
	/* the paragraph editor's title card: the CodeMirror popup's look, which
	   its theme scopes to a CodeMirror view */
	.blk :global(.link-complete) {
		position: absolute;
		z-index: 2;
		min-width: 220px;
		max-width: 420px;
		max-height: 10em;
		overflow-y: auto;
		padding: 4px;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-md);
		background: var(--surface);
		box-shadow: 0 5px 16px -7px var(--sheet-shadow);
		font-family: var(--sans);
		white-space: normal;
		user-select: none;
		cursor: default;
	}
	.blk :global(.link-complete [role='option']) {
		display: flex;
		gap: 14px;
		align-items: baseline;
		padding: 3px 8px;
		border-radius: var(--radius-sm);
	}
	.blk :global(.link-complete [aria-selected]) {
		background: var(--cursorbg);
	}
	.blk :global(.link-complete .label) {
		flex: 1;
		overflow: hidden;
		font: 400 calc(13px * var(--ui-scale)) var(--sans);
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.blk :global(.link-complete .label b) {
		font-weight: 600;
	}
	.blk :global(.link-complete .detail) {
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
		white-space: nowrap;
	}
	@keyframes blk-lit {
		from {
			background: transparent;
			box-shadow: none;
		}
	}
	.body > .settled,
	li.settled > .lt {
		--spread: 6px;
		border-radius: var(--radius-sm);
		animation: blk-settle var(--duration-fast) var(--ease-out);
	}
	li.settled > .lt {
		--spread: 3px;
	}
	@keyframes blk-settle {
		from {
			background: var(--cursorbg);
			box-shadow:
				calc(-1 * var(--spread)) 0 0 var(--cursorbg),
				var(--spread) 0 0 var(--cursorbg);
		}
		to {
			background: transparent;
			box-shadow: none;
		}
	}

	/* --measure, not a max-width, which would follow .pane's width tween and
	   re-wrap the prose on every frame */
	.body > :global(*) {
		--column: min(660px, var(--measure));
		width: var(--column);
	}

	.backlinks {
		/* above the format bar, so its shadow falls on the body alone */
		position: relative;
		z-index: 1;
		background: var(--surface);
		flex: none;
		border-top: 1px solid var(--hairline);
		padding: 10px 22px 14px;
	}
	.backlinks h4 {
		font: 400 calc(10px * var(--ui-scale)) var(--mono);
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--muted);
		margin: 0 0 6px;
	}
	.backlinks a {
		display: block;
		width: fit-content;
		font-family: var(--list-face);
		font-size: calc(13px * var(--list-scale));
		padding: 1px 0;
	}
	:global(html[data-list-titles='serif']) .backlinks a {
		font-size: calc(14.5px * var(--list-scale));
	}

	/* NORMAL/INSERT: the CodeMirror host. It keeps the reading view's measure and
	   ground, so entering the editor changes the type, never the page. */
	.raw {
		flex: 1;
		width: 100%;
		max-width: 704px;
		margin: 0 auto;
		min-height: 0;
		outline: 0;
		background: var(--surface);
		color: var(--ink);
		font-size: calc(13px * var(--note-scale));
	}
	/* A heading's row is as tall as any other row, because the editor counts the
	   rows of a wrapped line by that height. */
	.raw :global(.cm-h) {
		line-height: 1lh;
		font-size: min(calc(13px * var(--heading-scale)), 0.9lh);
	}
	.raw :global(.cm-h1) {
		font-size: min(calc(13px * 19 / 14.5 * var(--heading-scale)), 0.9lh);
	}
	.raw :global(.cm-h2) {
		font-size: min(calc(13px * 17 / 14.5 * var(--heading-scale)), 0.9lh);
	}
	.raw :global(.cm-h3) {
		font-size: min(calc(13px * 15.5 / 14.5 * var(--heading-scale)), 0.9lh);
	}
	.raw > :global(textarea) {
		display: block;
		width: 100%;
		height: 100%;
		border: 0;
		opacity: 0;
		resize: none;
	}
</style>
