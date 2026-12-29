// Layout math belongs in $lib/stack and DOM-dependent behavior in keys.ts.

import { browser } from '$app/environment';
import { tick } from 'svelte';

import {
	blockBounds,
	deleteBlock,
	isDone,
	joinBlocks,
	leadOf,
	lineCol,
	lineEnd,
	lineStart,
	promoteLine,
	setApart,
	splitBlock,
	splitItem,
	toggleCheckbox,
	toggleTodoOrStrike
} from '$lib/notes/edit';
import {
	allFoldLines,
	cursorTargets,
	emptyBox,
	firstLink,
	foldableAncestor,
	itemPath,
	listDepth,
	listPrefix,
	parseBlocks,
	QUOTE_RE,
	subtreeFoldLines,
	subtreeLastLine,
	type Block,
	type CursorTarget
} from '$lib/notes/md';
import {
	asOneUpdate,
	commitTitle,
	discardDoc,
	docEmpty,
	docWritten,
	flushStore,
	holdWrites,
	noteHistory,
	setBodyApplier,
	setEarlyEdits,
	spliceBody,
	typingHere,
	type Anchor,
	type NoteHistory,
	type Walked
} from '$lib/notes/docs-chunk';
import { createPrivate } from '$lib/notes/create';
import { removeRange } from '$lib/notes/remove';
import { diffSplice, fitsAround } from '$lib/notes/splice';
import { setBlockKind, syntaxEnd, type BlockKind, type FormatCmd } from '$lib/notes/format';
import { classify, freeText, normalize } from '$lib/notes/query';
import {
	nextMarker,
	renumberShift,
	renumberTail,
	type OpenKind,
	type Renumber
} from '$lib/notes/renumber';
import { isMinted, markMinted, newNoteId } from '$lib/notes/minted';
import { moveBlock } from '$lib/notes/move';
import { pasteLines } from '$lib/notes/paste-lines';
import { perNote } from '$lib/notes/per-note';
import { saves } from '$lib/notes/saves';
import { hitOf, preview, snippetFor } from '$lib/notes/snippet';
import { notes } from '$lib/notes/store.svelte';
import { fieldTitle, TITLE_CHARS_NOTICE } from '$lib/notes/title';
import type { Hit, Note, WriteKind } from '$lib/notes/types';
import { STEP_MS, clampWindow, computeK, layoutWidths, type Layout } from '$lib/stack/layout';

import {
	blockSpan,
	deleteLines,
	pasteAt,
	pasteBelow,
	shiftLines,
	subtreeSpan,
	targetRange,
	trimBlankEdges,
	type LineRange
} from './edits';
import type { BlockEditorHandle, BlockIntent, EditorRange } from './editor-chunk';
import { dropRejection, surfaceError } from './errors';
import { foldLineMap, type LineMove, mapLines, moveLine, spliceMoves } from './folds';
import { Grammar } from './grammar.svelte';
import { openExternal } from './links';
import { notice } from './notice.svelte';
import { HintMode } from './surfaces/hints.svelte';
import { LineMenu } from './surfaces/line-menu.svelte';
import { NoteMenu } from './surfaces/menu.svelte';
import { RailFocus } from './surfaces/rail.svelte';
import { ReadersCard } from './surfaces/readers.svelte';
import { TagRow } from './surfaces/tag-row.svelte';
import { FIND, FOLLOW, tour } from './tour.svelte';
import {
	flatStops,
	motionTarget,
	operatorRange,
	type Motion,
	type Operator,
	type OperatorMotion,
	type StopRange
} from './motions';
import { BOX_DIAL, prefs } from './prefs.svelte';
import { exactOrLog, selectNote, selectSource, type EditableSelection } from './selection';
import { pageStops, settingsRows, type SettingsPage } from './settings';
import {
	applyBack,
	applyForward,
	changeEnd,
	diffBodies,
	diffChanged,
	UndoTree,
	type UndoEntry,
	type UndoNode
} from './undo';

export interface NotePaneState {
	type: 'note';
	id: string;
	cur: number;
	/** Source lines of the folds the user closed. */
	closed: number[];
	/** The title field's text while the field is open. */
	given?: string;
	/** The title field takes focus when it mounts. */
	focusTitle?: true | 'select';
	/** A draft's label, offered in the title field. Enter accepts it; leaving it
	    untouched keeps the note a draft. */
	suggested?: string;
	/** The line where the last block session ended, and its caret as an offset
	    past the block's marker. */
	lastBlock?: { line: number; at: number };
}

export interface QueryPaneState {
	type: 'query';
	/** Blank matches every note. */
	q: string;
	/** 0 is the query field, 1 to n are its result rows. Read it through
	    `queryCur`, since the hits can shrink below it. */
	cur: number;
}

export type PaneState = NotePaneState | QueryPaneState;

/** A collapsed pane's spine label for a blank query. */
export const ALL_LABEL = 'all';

type InsertKind = 'i' | 'o' | 'O' | 'A' | 'c';

type DirectInsert = Exclude<InsertKind, 'c'>;

/** Modeline shows these strings to the user. */
export type AppMode = 'reader' | 'normal' | 'insert' | 'replace';

export type Overlay = 'palette' | 'settings' | 'help' | 'cmdline';

export type OpMotion = OperatorMotion | 'M';

interface OpSpan {
	p: NotePaneState;
	note: Note;
	blocks: Block[];
	/** Source line of the cursor's stop. */
	line: number;
	range: StopRange;
	inner: LineRange;
	lines: string[];
}

/** Whether Backspace at a block's start can join it into `t`, the stop above.
    A list item has no block of its own. */
const joinable = (blocks: Block[], t: CursorTarget) => {
	const b = blocks.find((b) => b.kind !== 'list' && b.line === t.line);
	return !b || b.kind === 'p' || b.kind === 'h' || b.kind === 'quote' || b.kind === 'fndef';
};

/** The last `d`, so a paste right after it restores the cut's blank lines.
    `line` is the stop the cut left the cursor on, null when it emptied the note.
    The record only applies while the note, that stop and the register are as
    the cut left them, so it never needs clearing. */
interface LastCut {
	id: string;
	before: string;
	after: string;
	line: number | null;
	/** Nothing followed the cut. `p` then puts the old body back, as `P` does. */
	tail: boolean;
	/** The register's first line in `before`. */
	firstLine: number;
	/** The blank lines the cut took beyond the register's. */
	gap: number;
	register: string[];
}

const contentEnd = (blocks: Block[], t: CursorTarget) =>
	t.foldLine !== null ? subtreeLastLine(blocks, t.line) : t.lend;

/**
 * The last change made in reader mode, for `.` to re-run as a command at the
 * cursor, not a patch re-applied at its old lines.
 *
 * `i` and `A` aren't recorded, since reader mode has no cursor inside a stop.
 */
export type Change =
	| { kind: 'delete'; motion: OpMotion; count: number | null }
	| { kind: 'change'; motion: OpMotion; count: number | null; lines: string[] }
	| { kind: 'open'; how: OpenKind; lines: string[] }
	| { kind: 'paste'; before: boolean; count: number }
	| { kind: 'shift'; dir: 1 | -1; motion: OpMotion; count: number | null }
	| { kind: 'todo'; count: number }
	| { kind: 'promote' };

/** railW must match --rail-w in tokens.css. */
const barh = () => BOX_DIAL.base.desktop * Number(prefs.uiBox);
export const railW = () => barh() + 12;
export const stripH = () => barh() - 4;

const askedOf = (q: string) => freeText(classify(q));

function unwritten(p: NotePaneState): boolean {
	const n = notes.byId(p.id);
	return (
		isMinted(p.id) && !docWritten(p.id) && !p.given?.trim() && !n?.body.trim() && !n?.tags.length
	);
}

/** The same row object while its note is unchanged, so its keyed row doesn't re-render. */
const untailedHit = perNote((n) => hitOf(n, preview(n.body)));

/** Saved per tab in sessionStorage, for its reloads, and in localStorage, for a new tab. */
const VIEW_KEY = 'ashtwin-view';

/** Pane identity and view state for a reload, never note data. */
type SavedPane =
	| { type: 'note'; id: string; cur: number; closed: number[] }
	| { type: 'query'; q: string; cur: number };

interface SavedView {
	panes: SavedPane[];
	focus: number;
	ws: number;
}

type SavedNotePane = Extract<SavedPane, { type: 'note' }>;

/** A saved note pane whose note isn't in the offline copy. It stays out of the
    stack, and in the saved view, until the store has the note or a fetched
    corpus lacks it. `after` is what preceded it in the saved view, nearest
    first; the pane goes back after the first of those in the stack. */
interface HeldPane {
	held: SavedNotePane;
	after: (PaneState | HeldPane)[];
	focused?: true;
}

const isIndex = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

/** localStorage is user-writable, so only accept the shape saveView writes. */
function parseView(raw: string | null): SavedView | null {
	if (!raw) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== 'object' || parsed === null) return null;
	const { panes, focus, ws } = parsed as Record<string, unknown>;
	if (!Array.isArray(panes) || !isIndex(focus) || !isIndex(ws)) return null;
	const out: SavedPane[] = [];
	for (const p of panes) {
		if (typeof p !== 'object' || p === null) return null;
		const f = p as Record<string, unknown>;
		// without `closed`, the saved `cur` may be another stop, so the cursor starts at the top
		const closed = f.closed ?? [];
		if (
			f.type === 'note' &&
			typeof f.id === 'string' &&
			isIndex(f.cur) &&
			Array.isArray(closed) &&
			closed.every((l) => isIndex(l))
		) {
			out.push({ type: 'note', id: f.id, cur: f.closed ? f.cur : 0, closed: closed as number[] });
		} else if (f.type === 'query' && typeof f.q === 'string' && isIndex(f.cur)) {
			// pane.q is always normalized (#setQuery)
			out.push({ type: 'query', q: normalize(f.q), cur: f.cur });
		} else return null;
	}
	return { panes: out, focus, ws };
}

/** A stale saved fold line would close the fold that a later edit makes on
    its line. */
function restoredPane(p: SavedNotePane): NotePaneState | null {
	const note = notes.byId(p.id);
	if (!note) return null;
	const folds = new Set(allFoldLines(parseBlocks(note.body)));
	return { type: 'note', id: p.id, cur: p.cur, closed: p.closed.filter((l) => folds.has(l)) };
}

/** The structural edit an `o`/`O`/`c` entry implies. The editor opens on `doc`
    and dispatches `edit` as its first change, so normal-mode `u` reverts it. A
    session abandoned before the editor mounts has written nothing. */
export type InsertSeed = { doc: string; edit: { from: number; to: number; insert: string } };

const STORE_MS = 1000;

/** `on` restates `pane.type` so the union narrows on it. */
type InsertBase =
	| {
			on: 'note';
			pane: NotePaneState;
			/** Offset into the body after the seed is applied. */
			caret: number;
			/** Absent for `i`/`A`, which splice nothing. */
			seed?: InsertSeed;
			lineAt?: Anchor;
			/** The history's depth when a session below the last block began. Its
			    first step writes the blank line above it. */
			below?: number;
			/** Reads the live editor buffer, lent by the pane that mounted it. */
			buffer?: () => string;
			/** The buffer's edits reach the note's live doc as they're typed. */
			bound?: boolean;
			editor?: FormatEditor;
			/** The body at entry, and the only record of it. */
			body: string;
			/** The body the save last stored. */
			based: string;
			/** Cursor line at entry. */
			line: number;
			/** The line to leave the cursor on at exit. */
			land: number;
			how: InsertKind;
			motion?: OpMotion;
			count?: number | null;
			/** Where `o`/`O`/`c` spliced their line, and the body after that splice,
			    so Esc can read back the typed text for `.`. */
			repeat: { start: number; spliced: string } | null;
			/** The block that contains the editor in a modeless session, by source
			    line. The editor keeps the lines current as the text grows. */
			block?: SessionBlock;
	  }
	| { on: 'query'; pane: QueryPaneState; caret: number; buffer?: () => string };

type OpenedBlock = {
	line: number;
	lend: number;
	enter?: { x: number; edge: 'top' | 'bottom' };
	/** The other end of the range that the editor opens with selected. */
	anchor?: number;
	/** A new block, which no rendered block hosts. */
	apart?: boolean;
	/** The new block has no text. Its blank lines are then unwritten, and
	    `line` can be the line of the block below it. */
	blank?: boolean;
	/** A command that the editor runs once it mounts. */
	then?: FormatCmd;
};

type SessionBlock = OpenedBlock & {
	/** What the pane draws around the editor. */
	picture: Picture;
	/** The store's text before and after the open block's region when the
	    last picture was built. */
	head: string;
	tail: string;
	/** Set when the editor mounts. */
	range?: () => EditorRange;
	shape?: Shape;
};

type PlaceSort = 'end' | 'list' | 'before';

/** The facts of the open block that a moved picture must keep. `kind` null is
    a block the parse has no block for, which never moves. */
type Shape =
	| { of: 'apart'; sort: PlaceSort }
	| { of: 'item'; depth: number }
	| { of: 'block'; kind: Block['kind'] | null; lines: number };

/** The note around an open block, in its own lines. `line` to `lend` are the
    open block's lines, with its text at open. `caret` is the position of a new
    block. A peer's edit moves the picture; the user's edits never do. */
export type Picture = { body: string; line: number; lend: number; caret: number; closed: number[] };

/** A new block is drawn above block `at`, or inside the list `at`, above its item `item`. */
export type ApartPlace = { at: number; item: number };

export const NOT_APART: ApartPlace = { at: -1, item: -1 };

/** `blocks` must be the parse of `body`. */
export function apartOf(blocks: Block[], body: string, caret: number): ApartPlace {
	// a new block at the note's start opens above the block on its line
	const row = caret ? lineCol(body, caret)[0] : -1;
	const below = blocks.findIndex((b) => (b.kind === 'list' ? b.items[0]!.line : b.line) > row);
	const at = below < 0 ? blocks.length : below;
	const list = blocks[at - 1];
	const item = list?.kind === 'list' ? list.items.findIndex((it) => it.line > row) : -1;
	return item > 0 ? { at: at - 1, item } : { at, item: -1 };
}

type NoteSession = Extract<InsertBase, { on: 'note' }>;

type BoundBlock = NoteSession & {
	block: SessionBlock & { range: () => EditorRange };
};

function boundBlockOn(s: InsertBase | null, id: string): s is BoundBlock {
	return s?.on === 'note' && s.pane.id === id && s.bound === true && !!s.block?.range;
}

const space = (c: string | undefined) => c !== undefined && /\s/.test(c);

function onto(from: string, to: string): (at: number) => number {
	const d = diffSplice(from, to);
	return (at) => (at <= d.at ? at : Math.max(d.at, at + d.insert.length - d.del));
}

/** `body` without its blank line `row` and one blank line next to it, and
    the end of the text above it, or 0. */
function withoutLine(body: string, row: number): [string, number] {
	const lines = body.split('\n');
	const above = row > 0 && !lines[row - 1]!.trim();
	const start = above ? row - 1 : row;
	const below = !above && row + 1 < lines.length && !lines[row + 1]!.trim();
	lines.splice(start, above || below ? 2 : 1);
	const text = lines.join('\n');
	let last = start - 1;
	while (last >= 0 && !lines[last]!.trim()) last--;
	return [text, last < 0 ? 0 : lineStart(text, last) + lines[last]!.length];
}

function blankBetween(text: string, a: number, b: number): boolean {
	if (a > b) return false;
	for (let i = a; i < b; i++) if (!space(text[i])) return false;
	return true;
}

function runAround(text: string, from: number, to: number): [number, number] {
	let start = from;
	while (start > 0 && space(text[start - 1])) start--;
	let end = to;
	while (end < text.length && space(text[end])) end++;
	if (end < text.length) end = Math.max(to, text.lastIndexOf('\n', end - 1) + 1);
	return [start, end];
}

/** The part of `text` that the open block's typing can change, from the
    editor's range. A block's or an item's range must be whole lines. */
function regionOf(text: string, from: number, to: number, shape: Shape): [number, number] {
	if (shape.of === 'apart') return runAround(text, from, to);
	return [shape.of === 'item' ? from + listPrefix(text.slice(from, to)).length : from, to];
}

function pictureRegion(p: Picture, shape: Shape): [number, number] {
	if (shape.of === 'apart') return runAround(p.body, p.caret, p.caret);
	const { from, to, prefix } = blockBounds(p.body, p);
	return [shape.of === 'item' ? from + prefix : from, to];
}

function newlines(text: string, from = 0, to = text.length): number {
	let n = 0;
	for (let i = text.indexOf('\n', from); i >= 0 && i < to; i = text.indexOf('\n', i + 1)) n++;
	return n;
}

function blockAt(blocks: Block[], line: number): Exclude<Block, { kind: 'list' }> | undefined {
	for (const b of blocks) if (b.kind !== 'list' && b.line === line) return b;
	return undefined;
}

function shapeOf(p: Picture, apart: boolean): Shape {
	const blocks = parseBlocks(p.body);
	if (apart) {
		const place = apartOf(blocks, p.body, p.caret);
		const sort = place.at === blocks.length ? 'end' : place.item > 0 ? 'list' : 'before';
		return { of: 'apart', sort };
	}
	const path = itemPath(blocks, p.line);
	if (path) return { of: 'item', depth: path.length };
	const b = blockAt(blocks, p.line);
	return { of: 'block', kind: b?.kind ?? null, lines: b ? b.lend - b.line : 0 };
}

function sameShape(a: Shape, b: Shape): boolean {
	if (a.of === 'apart') return b.of === 'apart' && a.sort === b.sort;
	if (a.of === 'item') return b.of === 'item' && a.depth === b.depth;
	return b.of === 'block' && a.kind !== null && a.kind === b.kind && a.lines === b.lines;
}

/** `closed` is in the lines of `text`, and a fold on the region's first line
    comes from there only for a new block; the user's typing can drop the
    open item's fold from `closed`. */
function foldsInto(
	closed: number[],
	text: string,
	[start, end]: [number, number],
	added: number,
	shape: Shape
): number[] {
	const first = newlines(text, 0, start);
	const last = first + newlines(text, start, end);
	const tailLine = end === 0 || text[end - 1] === '\n' ? last : last + 1;
	const above = (f: number) => f < first || (f === first && shape.of === 'apart');
	return closed.flatMap((f) => (above(f) ? [f] : f >= tailLine ? [f + added] : []));
}

/** With `caret` the editor opens there, and `anchor` is the other end of a
    range that it opens with selected. With `select` that range is selected
    again and no editor opens. */
export type SelectionEdit =
	{ body: string; caret: number; anchor?: number } | { body: string; select: [number, number] };

export type FormatEditor = Pick<BlockEditorHandle, 'formats' | 'format'>;

export type InsertSession = Readonly<InsertBase>;

export type Surface = NoteMenu | LineMenu | TagRow | HintMode | RailFocus | ReadersCard;

export class App {
	panes = $state<PaneState[]>([]);
	focus = $state(0);
	ws = $state(0);
	/** Window steps arriving closer together than STEP_MS. Panes must snap
	    while it's set. */
	scrub = $state(false);
	/** In normal, insert and replace mode the editor has the keyboard, and only
	    the editor ($lib/app/editor) switches between those three. */
	mode = $state<AppMode>('reader');
	linkIdx = $state(-1);
	/** keys.ts sets this, so `.` can resolve `M` without this file importing
	    $lib/app/screen. */
	middleStop: (() => number | null) | null = null;
	/** Stack sets this. clampWs calls it first, so a key press, a click or an
	    opened pane ends a glide. */
	stopGlide: (() => void) | null = null;
	/** The pane H or L is sliding, until its step ends. Stack draws it over the
	    panes it passes. */
	carried = $state.raw<PaneState | null>(null);

	overlay = $state<Overlay | null>(null);
	surface = $state<Surface | null>(null);
	settingsSel = $state(0);
	/** null is the first page of the settings sheet. */
	settingsPage = $state<SettingsPage | null>(null);
	/** The sheet and the key handler read this one list. Each open builds it
	    again, because the color row reads storage, not state. */
	readonly settingsRows = $derived(this.overlay === 'settings' ? settingsRows() : []);
	readonly settingsPageStops = $derived(pageStops(this.settingsRows, this.settingsPage));
	/** The cursor stops that j and k reach after the preference rows, as
	    SettingsList drew them. */
	settingsStops = { from: 0, count: 0 };
	grammar = new Grammar();
	/** The unnamed register: lines cut by d/c or copied by y, pasted by p/P.
	    Global, like vim's. */
	register: string[] | null = null;
	#lastCut: LastCut | null = null;
	// eslint-disable-next-line svelte/prefer-svelte-reactivity -- command data, never rendered
	#undoTrees = new Map<string, UndoTree>();
	/** Global, so `.` can repeat a change in another note. */
	lastChange: Change | null = null;
	/** A row is the same object while its note and the pane's free text are
	    the same, so a keystroke redraws only the rows that changed. */
	#textRows = new WeakMap<QueryPaneState, { asked: string; row: (n: Note) => Hit }>();
	/** The session belongs to the pane it started on, even if focus moves away
	    before Esc. Non-null while `mode !== 'reader'`, and only `exitEditor`
	    clears it. */
	#insertBase = $state<InsertBase | null>(null);

	/** In viewport coordinates. Not a surface, since the editor keeps keyboard
	    focus while the menu is open. */
	formatMenu = $state<{ x: number; y: number } | null>(null);

	viewport = $state({
		w: browser ? window.innerWidth : 1280,
		h: browser ? window.innerHeight : 800
	});

	readonly stackW = $derived(this.viewport.w - (prefs.nav === 'rail' ? railW() : 0));
	readonly stackH = $derived(this.viewport.h - (prefs.nav === 'strip' ? stripH() : 0));

	readonly layout: Layout = $derived(
		layoutWidths({
			W: this.stackW,
			H: this.stackH,
			N: this.panes.length,
			ws: this.ws,
			focus: this.focus,
			mode: prefs.gutter,
			labels: this.panes.map((p) => this.labelOf(p)),
			tabScale: Number(prefs.uiSize)
		})
	);

	/* Writes go through openSurface and each class's close(). */
	get noteMenu(): NoteMenu | null {
		return this.surface instanceof NoteMenu ? this.surface : null;
	}
	get lineMenu(): LineMenu | null {
		return this.surface instanceof LineMenu ? this.surface : null;
	}
	get tagRow(): TagRow | null {
		return this.surface instanceof TagRow ? this.surface : null;
	}
	get railFocus(): RailFocus | null {
		return this.surface instanceof RailFocus ? this.surface : null;
	}
	get readersCard(): ReadersCard | null {
		return this.surface instanceof ReadersCard ? this.surface : null;
	}
	/** Active hint chips (f), for Hints.svelte. */
	get hints(): HintMode['chips'] | null {
		return this.surface instanceof HintMode ? this.surface.chips : null;
	}

	/** Openers must set the surface only through here, so the outgoing
	    surface's close() runs (a tag row's commits its half-typed chip). */
	openSurface(s: Surface | null) {
		this.surface?.close();
		this.surface = s;
	}

	/** Surfaces clear themselves through this from close(); openers use
	    openSurface. */
	dismiss(s: Surface) {
		if (this.surface === s) this.surface = null;
	}

	clearHints() {
		if (this.surface instanceof HintMode) this.surface.close();
	}

	labelOf(p: PaneState): string {
		if (p.type === 'note') return notes.byId(p.id)?.title ?? '…';
		return p.q || ALL_LABEL;
	}

	/** Gates the page's save $effect. Don't gate it on `notes.loaded`, which is
	    true while the page waits on undelivered notes before init(); a save in
	    that gap would overwrite the stored view with the unrestored stack. */
	restored = $state(false);

	/** Raw, because entries refer to each other by identity, which a deep proxy
	    would break. */
	#held = $state.raw<HeldPane[]>([]);
	/** Where the restore left the focus. While the focus stays there, a held
	    pane that had the focus takes it back. */
	#restoredFocus: PaneState | undefined;
	/** After a reload that changes nothing, a save must not overwrite the
	    view a new tab opens on. */
	#restoredJson: string | null = null;

	init() {
		this.panes = [];
		this.focus = 0;
		this.#held = [];
		if (!this.#restoreView()) this.openQuery('');
		this.#restoredFocus = this.focused();
		this.#restoredJson = this.#viewJson();
		this.restored = true;
	}

	/** The desktop page calls this from a $effect, so the reads here are what
	    subscribe it. */
	saveView() {
		if (!browser) return;
		const json = this.#viewJson();
		sessionStorage.setItem(VIEW_KEY, json);
		if (json !== this.#restoredJson) {
			this.#restoredJson = null;
			localStorage.setItem(VIEW_KEY, json);
		}
	}

	#viewJson(): string {
		const order = this.#withHeld();
		const at = (p: PaneState | HeldPane | undefined) => (p ? Math.max(0, order.indexOf(p)) : 0);
		const view: SavedView = {
			panes: order.map((p) =>
				'held' in p
					? p.held
					: p.type === 'note'
						? { type: 'note', id: p.id, cur: p.cur, closed: [...p.closed] }
						: { type: 'query', q: p.q, cur: p.cur }
			),
			focus: at(this.panes[this.focus] ?? this.#held.find((h) => h.focused)),
			ws: at(this.panes[this.ws])
		};
		return JSON.stringify(view);
	}

	#withHeld(): (PaneState | HeldPane)[] {
		const out: (PaneState | HeldPane)[] = [...this.panes];
		for (const h of this.#held) {
			const prev = h.after.find((p) => out.includes(p));
			out.splice(prev ? out.indexOf(prev) + 1 : 0, 0, h);
		}
		return out;
	}

	/** A pane whose note isn't in the corpus drops out, but against the offline
	    copy, which can lack a recent note, it's held instead. Cursors aren't
	    clamped here; every read clamps them. */
	#restoreView(): boolean {
		if (!browser) return false;
		const view = parseView(sessionStorage.getItem(VIEW_KEY) ?? localStorage.getItem(VIEW_KEY));
		if (!view) return false;
		const panes: PaneState[] = [];
		// the saved order: an index into `panes`, or a held pane
		const order: (number | HeldPane)[] = [];
		let focus = view.focus;
		let ws = view.ws;
		for (const [i, p] of view.panes.entries()) {
			const pane: PaneState | null =
				p.type === 'query' ? { type: 'query', q: p.q, cur: p.cur } : restoredPane(p);
			if (pane) {
				order.push(panes.push(pane) - 1);
				continue;
			}
			if (i < view.focus) focus--;
			if (i < view.ws) ws--;
			if (notes.cached && p.type === 'note')
				order.push(
					i === view.focus ? { held: p, after: [], focused: true } : { held: p, after: [] }
				);
		}
		this.panes = panes;
		const entries = order.map((o) => (typeof o === 'number' ? this.panes[o]! : o));
		for (const [k, e] of entries.entries())
			if ('held' in e) e.after = entries.slice(0, k).reverse();
		this.#held = entries.filter((e): e is HeldPane => 'held' in e);
		if (!panes.length) {
			if (view.panes.length && !this.#held.length) return false;
			// an emptied stack is a view too, and so is an all-held one; returning
			// false would make init open a blank query pane beside the held panes
			this.focusRail();
			return true;
		}
		this.ws = ws;
		this.setFocus(focus);
		return true;
	}

	settleHeld() {
		if (!this.#held.length) return;
		const focused = this.focused();
		const left = this.panes[this.ws];
		const panes: PaneState[] = [];
		const kept: HeldPane[] = [];
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- method-local, never escapes
		const settled = new Map<HeldPane, number>();
		let back = -1;
		for (const p of this.#withHeld()) {
			if (!('held' in p)) {
				panes.push(p);
				continue;
			}
			const pane = restoredPane(p.held);
			if (!pane) {
				if (notes.cached) kept.push(p);
				continue;
			}
			// a pane the user has opened on the note since keeps its own cursor and folds
			if (this.#panesOn(pane.id).length) continue;
			if (p.focused) back = panes.length;
			settled.set(p, panes.length);
			panes.push(pane);
		}
		if (kept.length === this.#held.length) return;
		if (panes.length !== this.panes.length) this.panes = panes;
		for (const h of kept)
			h.after = h.after.map((e) => {
				const i = 'held' in e ? settled.get(e) : undefined;
				return i === undefined ? e : this.panes[i]!;
			});
		this.#held = kept;
		// an all-held restore whose notes are all gone falls back as init does
		if (!this.#restoredFocus && !this.panes.length && !kept.length) return this.openQuery('');
		if (!settled.size) return;
		// with no focused pane, keyboard input would stay on the rail
		if (!focused) return this.setFocus(Math.max(0, back));
		this.focus = this.panes.indexOf(focused);
		this.clampWs(left ? this.panes.indexOf(left) : this.ws);
		if (back >= 0 && focused === this.#restoredFocus && this.#idle()) this.setFocus(back);
	}

	#lastStep = -Infinity;
	#scrubTimer: ReturnType<typeof setTimeout> | undefined;

	/** Call only when `ws` moves or movePane moves a pane. A resize that doesn't
	    move `ws` keeps the stack pinned to its container, and snapping the panes
	    would unpin it. */
	#markStep() {
		const now = performance.now();
		if (now - this.#lastStep < STEP_MS) this.scrub = true;
		this.#lastStep = now;
		clearTimeout(this.#scrubTimer);
		this.#scrubTimer = setTimeout(() => {
			this.scrub = false;
			this.carried = null;
		}, STEP_MS);
	}

	clampWs(want = this.ws) {
		this.stopGlide?.();
		if (!this.panes.length) {
			this.ws = 0;
			return;
		}
		const k = computeK(this.stackW, this.panes.length);
		const next = clampWindow(want, this.focus, this.panes.length, k);
		if (next === this.ws) return;
		this.#markStep();
		this.ws = next;
	}

	setViewport(w: number, h: number) {
		this.viewport = { w, h };
		this.clampWs();
	}

	setFocus(i: number) {
		this.#takeFocus(Math.max(0, Math.min(i, this.panes.length - 1)));
		this.clampWs();
	}

	/** Moves the window to `ws` and drags the focus into it. clampWs would
	    instead stop the glide and pull the window back to the focus. */
	glideTo(ws: number) {
		const k = computeK(this.stackW, this.panes.length);
		const f = Math.max(ws, Math.min(this.focus, ws + k - 1));
		if (f !== this.focus) this.#takeFocus(f);
		this.ws = ws;
	}

	stepWindow(dir: number) {
		this.stopGlide?.();
		const k = computeK(this.stackW, this.panes.length);
		const next = Math.max(0, Math.min(this.ws + dir, this.panes.length - k));
		if (next === this.ws) return;
		this.#markStep();
		this.glideTo(next);
	}

	movePane(by: number) {
		const from = this.focus;
		const to = Math.max(0, Math.min(from + by, this.panes.length - 1));
		if (to === from) return;
		const pane = this.panes[from]!;
		this.panes.splice(from, 1);
		this.panes.splice(to, 0, pane);
		this.carried = pane;
		this.focus = to;
		// panes slide even where the window stays, so every move is a step
		const ws = this.ws;
		this.clampWs();
		if (this.ws === ws) this.#markStep();
	}

	#takeFocus(next: number) {
		// a re-focus of the same pane keeps the menus, since a pane's mousedown
		// fires before its buttons' clicks
		if (next !== this.focus) {
			this.noteMenu?.close();
			this.lineMenu?.close();
			this.tagRow?.close();
			this.readersCard?.close();
		}
		// re-focusing the session's pane (a click in its input) must not end it
		const open = this.#insertBase;
		if (open && this.panes[next] !== open.pane) this.exitEditor(open.buffer?.() ?? null);
		// a click must not leave an operator armed for the next keystroke
		this.grammar.clear();
		this.focus = next;
		this.linkIdx = -1;
		this.railFocus?.close();
	}

	/** With vim keys off, a rail surface would take every key while no pane is
	    open. */
	focusRail() {
		if (prefs.vim === 'on') this.openSurface(new RailFocus(this));
	}

	openSettings(page: SettingsPage | null = null) {
		this.settingsPage = page;
		this.settingsSel = 0;
		this.overlay = 'settings';
	}

	settingsTo(page: SettingsPage | null) {
		const from = this.settingsPage;
		this.settingsPage = page;
		this.settingsSel = from && !page ? Math.max(0, this.settingsPageStops.indexOf(from)) : 0;
	}

	settingsBack() {
		if (this.settingsPage) this.settingsTo(null);
		else this.overlay = null;
	}

	/** A page can have no stop while the account lists load, and the cursor
	    is then 0. */
	settingsSelTo(i: number) {
		const { from, count } = this.settingsStops;
		this.settingsSel = Math.max(0, Math.min(from + count - 1, i));
	}

	focused(): PaneState | undefined {
		return this.panes[this.focus];
	}

	/** A pane must render its editor on this, not on `mode === 'insert' &&
	    isFocused`; those two are kept in step only by the statement order in
	    `#takeFocus`. */
	get insertPane(): PaneState | null {
		return this.#insertBase?.pane ?? null;
	}

	get insert(): InsertSession | null {
		return this.#insertBase;
	}

	/** Call before an editor binds to the note's live doc and dispatches its
	    seed; if the doc went live after entry, the visit's steps begin here. */
	beginVisit(pane: PaneState) {
		const s = this.#insertBase;
		if (s?.on === 'note' && s.pane === pane) this.#startVisit(s);
	}

	/**
	 * Lends the session the live buffer, so state can end a session the pane
	 * didn't end itself (a click onto another pane). An `early` lend, from the
	 * pane's field before the editor mounts, only sets `buffer`; storing the
	 * rest would make the doc unwritable, and the editor would mount unbound.
	 */
	lendBuffer(
		pane: PaneState,
		read: () => string,
		lent: {
			editor?: FormatEditor;
			bound?: boolean;
			seeded?: boolean;
			early?: boolean;
			range?: () => EditorRange;
		} = {}
	) {
		const s = this.#insertBase;
		if (s?.pane !== pane) return;
		s.buffer = read;
		if (s.on !== 'note' || lent.early) return;
		s.editor = lent.editor;
		s.bound = lent.bound;
		if (s.block) s.block.range = lent.range;
		// an editor that dropped its seed wrote nothing for an abandon to revert
		if (!lent.seeded) s.seed = undefined;
		if (!lent.bound) this.#storeWhileOpen(s);
	}

	/** Call before a control acts on its pane. A click focuses the pane through
	    its `mousedown` (Stack.svelte), but a key press on the same button
	    doesn't, and `enterInsert` and `openNote` act on the focused pane. */
	focusPane(p: PaneState) {
		const i = this.panes.indexOf(p);
		if (i >= 0) this.setFocus(i);
	}

	/** Doesn't take the focus, since setFocus ends an open insert session. */
	#insertPane(pane: PaneState): number {
		const idx = Math.min(this.focus + 1, this.panes.length);
		this.panes.splice(idx, 0, pane);
		return idx;
	}

	openNote(id: string, replace = false) {
		const isTarget = (p: PaneState) => p.type === 'note' && p.id === id;
		if (!replace) {
			const existing = this.panes.findIndex(isTarget);
			if (existing >= 0) return this.setFocus(existing);
		} else {
			const keep = this.panes.find((p, i) => i >= this.focus && isTarget(p));
			this.#removePanes((p, i) => i > this.focus && p !== keep);
			if (keep) return this.setFocus(this.panes.indexOf(keep));
		}
		this.setFocus(this.#insertPane({ type: 'note', id, cur: 0, closed: [] }));
	}

	/** The server creates the note's row only once the doc has content, so a
	    new note closed empty leaves nothing. */
	newNote() {
		const id = newNoteId();
		markMinted(id);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a stamp, read once
		const stamp = new Date().toISOString();
		notes.insertLocal({
			id,
			title: '',
			titled: false,
			body: '',
			tags: [],
			created_at: stamp,
			updated_at: stamp
		});
		this.setFocus(this.#insertPane({ type: 'note', id, cur: 0, closed: [], given: '' }));
	}

	giveTitle(pane: NotePaneState, given: string | undefined) {
		if (given === undefined) {
			delete pane.given;
			delete pane.suggested;
		} else pane.given = given;
	}

	retitle(pane: NotePaneState, note: Note) {
		pane.focusTitle = true;
		const title = fieldTitle(note);
		if (note.titled === false && title) pane.suggested = title;
		this.giveTitle(pane, title);
	}

	chooseTitle(pane: NotePaneState, title: string) {
		this.focusPane(pane);
		pane.focusTitle = 'select';
		this.giveTitle(pane, title);
	}

	openQuery(q: string) {
		const next = normalize(q);
		const open = this.panes.find((p): p is QueryPaneState => p.type === 'query' && p.q === next);
		if (open) {
			this.focusPane(open);
			return;
		}
		const idx = this.#insertPane({ type: 'query', q: '', cur: 0 });
		this.setFocus(idx);
		// pass the reactive proxy, not the raw literal; writes must go through it
		this.#setQuery(this.panes[idx] as QueryPaneState, q, true);
	}

	/** The only place a pane's query changes. The query field must not pass
	    `land`, since the user is still typing there. */
	#setQuery(pane: QueryPaneState, q: string, land = false) {
		pane.q = normalize(q);
		pane.cur = land ? Math.min(1, this.hitsOf(pane).length) : this.queryCur(pane);
	}

	closePane() {
		const p = this.focused();
		if (p) this.#removePanes((x) => x === p);
	}

	/** With nothing to close, `#removePanes` would still call `focusRail()` and
	    refocus the rail the user left. */
	closePanesRight() {
		if (this.panes.length) this.#removePanes((_p, i) => i >= this.focus);
	}

	/** The only implementation of pane removal. */
	#removePanes(pred: (p: PaneState, i: number) => boolean) {
		const focused = this.focused();
		// resolve the predicate once, against the stack before removal; `gone`
		// runs again after `this.panes` is replaced, where an index predicate
		// would read the new array
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- method-local, never escapes
		const doomed = new Set(this.panes.filter(pred));
		const gone = (p: PaneState) => doomed.has(p);
		const kept = this.panes.filter((p) => !gone(p));
		const shown = (id: string) => kept.some((k) => k.type === 'note' && k.id === id);
		const empty = [...doomed].flatMap((p) => {
			// a deleted note has nothing to discard, and its doc must not take a
			// write; its socket would reconnect with the create intent
			if (p.type !== 'note' || !notes.byId(p.id) || shown(p.id)) return [];
			if (unwritten(p)) return [{ id: p.id, remote: false }];
			// a title keeps the note, whether committed or, on a shared note whose
			// doc didn't accept it, still typed
			if (p.given !== undefined) commitTitle(p.id);
			// check emptiness on the doc, since the store's copy lags it
			const bare = docEmpty(p.id) && typingHere(p.id) === null;
			return bare ? [{ id: p.id, remote: true }] : [];
		});
		for (const { id, remote } of empty) {
			// release the doc's sync tracking now, or its settle check marks the deleted id unsynced again
			discardDoc(id);
			void notes.discard(id, remote);
		}
		// the tag row's `sel` indexes the focused pane's tags, and a card whose
		// pane is gone would keep the keyboard with nothing drawn
		if (focused && gone(focused)) {
			this.tagRow?.close();
			this.readersCard?.close();
		}
		const before = this.panes.slice(0, this.focus).filter(gone).length;
		this.panes = kept;
		// setting `mode` directly would leave `o`/`c`'s unsaved splice in the store
		// with no undo entry
		if (focused && gone(focused) && this.mode !== 'reader') this.exitEditor(null);
		this.setFocus(focused && !gone(focused) ? this.panes.indexOf(focused) : this.focus - before);
		if (!this.panes.length) this.focusRail();
	}

	followTitle(title: string, replace = false) {
		const from = this.focused();
		const n = notes.byTitle(title);
		if (n) {
			if (from?.type === 'note' && from.id === tour.welcome?.id) tour.did(FOLLOW);
			return this.openNote(n.id, replace);
		}
		if (from?.type !== 'note') return;
		void notes.discover(title, from.id).then((found) => {
			if (!found) return;
			if (this.focused() === from) this.openNote(found.id, replace);
			else this.openBeside(found.id);
		});
	}

	/* ---- query panes ---- */

	hitsOf(pane: QueryPaneState): Hit[] {
		const asked = askedOf(pane.q);
		return notes.match(pane.q).map(asked === null ? untailedHit : this.#textRow(pane, asked));
	}

	#textRow(pane: QueryPaneState, asked: string): (n: Note) => Hit {
		let rows = this.#textRows.get(pane);
		if (rows?.asked !== asked) {
			const snippet = snippetFor(asked);
			rows = { asked, row: perNote((n) => hitOf(n, snippet(n.body))) };
			this.#textRows.set(pane, rows);
		}
		return rows.row;
	}

	/** Pass `hits` to reuse one `hitsOf` within a keypress or render. */
	queryCur(pane: QueryPaneState, hits: Hit[] = this.hitsOf(pane)): number {
		return Math.max(0, Math.min(pane.cur, hits.length));
	}

	#hitCursor(): { hits: Hit[]; cur: number } | null {
		const p = this.focused();
		if (p?.type !== 'query') return null;
		const hits = this.hitsOf(p);
		const cur = this.queryCur(p, hits);
		return cur === 0 ? null : { hits, cur };
	}

	queryOpen(replace = false) {
		const s = this.#hitCursor();
		if (s) this.#openFound(s.hits[s.cur - 1]!.id, replace);
	}

	queryEnter(replace = false) {
		const p = this.focused();
		if (p?.type !== 'query') return;
		const s = this.#hitCursor();
		if (s) this.#openFound(s.hits[s.cur - 1]!.id, replace);
		else this.editQuery(p);
	}

	#openFound(id: string, replace: boolean) {
		tour.did(FIND);
		this.openNote(id, replace);
	}

	yankHitTitle(count = 1) {
		const s = this.#hitCursor();
		if (!s) return;
		this.register = s.hits.slice(s.cur - 1, s.cur - 1 + count).map((h) => h.title);
		this.copyRegister();
	}

	copyRegister() {
		if (!this.register) return;
		navigator.clipboard
			?.writeText(this.register.join('\n'))
			.catch(dropRejection('clipboard write'));
	}

	/** A query pane's two controls are here because a component writing
	    `pane.cur`, an unbound prop, gets a Svelte ownership warning. */
	editQuery(pane: QueryPaneState) {
		this.focusPane(pane);
		pane.cur = 0;
		this.enterInsert('A');
	}

	openHit(pane: QueryPaneState, id: string, replace = false) {
		this.focusPane(pane);
		// by id, not row index; a click that commits an edited query re-runs the
		// search first
		pane.cur = this.hitsOf(pane).findIndex((h) => h.id === id) + 1;
		this.#openFound(id, replace);
	}

	toggleNoteMenu(pane?: PaneState, rename = true) {
		// menu actions such as delete must not race an uncommitted buffer
		if (this.mode !== 'reader') return;
		const idx = pane ? this.panes.indexOf(pane) : this.focus;
		const target = this.panes[idx];
		if (target?.type !== 'note') return;
		const open = !(this.noteMenu && idx === this.focus);
		this.setFocus(idx);
		// setFocus closes surfaces only on a focus change; openSurface also closes
		// a tag row on the same pane
		this.openSurface(open ? new NoteMenu(this, rename) : null);
	}

	reopenBlock(pane: NotePaneState) {
		const note = notes.byId(pane.id);
		const { line, at } = pane.lastBlock ?? { line: -1, at: 0 };
		const targets = this.targetsOf(pane);
		const back = targets.find((t) => t.line === line);
		const t = back ?? targets[0];
		if (!note || !t) return this.appendBlock(pane);
		const b = blockBounds(note.body, t);
		this.editBlock(pane, t.line, Math.min(b.from + b.prefix + (back ? at : 0), b.to));
	}

	/** Commits any open editor first, since the menu's edits must not race an
	    uncommitted buffer. */
	openLineMenu(
		pane: NotePaneState,
		line: number,
		last: number,
		x: number,
		y: number,
		selection = false
	) {
		this.commitEditor();
		this.focusPane(pane);
		this.openSurface(new LineMenu(this, pane, line, last, x, y, selection));
	}

	/** Any open editor commits first, because the card takes the keyboard. */
	toggleReaders(pane: NotePaneState) {
		this.commitEditor();
		const shown = this.readersCard?.pane === pane;
		this.focusPane(pane);
		this.openSurface(shown ? null : new ReadersCard(this, pane));
	}

	enterTagRow() {
		if (this.mode !== 'reader') return;
		this.grammar.clear();
		const p = this.focused();
		if (p?.type !== 'note' || !notes.byId(p.id)) return;
		this.linkIdx = -1;
		this.openSurface(new TagRow(this, p));
	}

	showHints() {
		const h = new HintMode(this);
		if (h.chips.length) this.openSurface(h);
	}

	followTag(pane: PaneState, tag: string) {
		this.focusPane(pane);
		this.openQuery(`tag:${tag}`);
	}

	/** The error handler is `then`'s second argument, not a `catch`, so a throw
	    while closing the panes isn't reported as a failed delete. */
	deleteNote(id: string) {
		void notes
			.delete(id)
			.then(
				() => this.#removePanes((p) => p.type === 'note' && p.id === id),
				surfaceError("couldn't delete note")
			);
	}

	/* ---- note panes: block cursor, folds, insert ---- */

	blocksOf(pane: NotePaneState): Block[] {
		return parseBlocks(notes.byId(pane.id)?.body ?? '');
	}

	/** Pass `blocks` to reuse a parse within one keypress. */
	targetsOf(pane: NotePaneState, blocks: Block[] = this.blocksOf(pane)) {
		return cursorTargets(blocks, (foldLine) => pane.closed.includes(foldLine));
	}

	/** Read the cursor's stop through here, since folding shrinks the stop list
	    without moving the cursor, and a raw `targets[p.cur]` can then be
	    undefined. */
	targetAt(pane: NotePaneState, targets: CursorTarget[] = this.targetsOf(pane)) {
		return targets[Math.min(pane.cur, targets.length - 1)];
	}

	#cursorNote() {
		const p = this.focused();
		if (p?.type !== 'note') return null;
		const note = notes.byId(p.id);
		if (!note) return null;
		const blocks = this.blocksOf(p);
		const targets = this.targetsOf(p, blocks);
		return { p, note, blocks, targets, target: this.targetAt(p, targets) };
	}

	#panesOn(id: string): NotePaneState[] {
		return this.panes.filter((p): p is NotePaneState => p.type === 'note' && p.id === id);
	}

	#cursorAt(pane: NotePaneState, stop: number, targets = this.targetsOf(pane)) {
		pane.cur = Math.max(0, Math.min(stop, targets.length - 1));
	}

	#landOnLine(pane: NotePaneState, line: number) {
		const targets = this.targetsOf(pane);
		const idx = targets.findIndex((t) => t.lend >= line);
		pane.cur = idx >= 0 ? idx : Math.max(0, targets.length - 1);
	}

	#beginInsert(base: InsertBase) {
		this.#stopStoring();
		this.#insertBase = base;
		this.mode = 'insert';
		this.linkIdx = -1;
		if (base.on === 'note') this.#startVisit(base);
	}

	#stopStoring = () => {};

	/** The doc stays unwritable until the session ends; the typing reaches the
	    doc only through the save. */
	#storeWhileOpen(base: Extract<InsertBase, { on: 'note' }>) {
		this.#stopStoring();
		const release = holdWrites(base.pane.id);
		const store = () => this.#storeBuffer(base);
		const hidden = () => document.visibilityState === 'hidden' && store();
		const timer = setInterval(store, STORE_MS);
		window.addEventListener('pagehide', store);
		document.addEventListener('visibilitychange', hidden);
		this.#stopStoring = () => {
			clearInterval(timer);
			window.removeEventListener('pagehide', store);
			document.removeEventListener('visibilitychange', hidden);
			release();
			this.#stopStoring = () => {};
		};
	}

	/** For an image paste, in the task of its insert, so the pasted line is in a
	    stored save from the paste on. */
	storeBufferNow(pane: PaneState) {
		const s = this.#insertBase;
		if (s?.on === 'note' && s.pane === pane && s.bound === false) this.#storeBuffer(s);
	}

	#storeBuffer(base: Extract<InsertBase, { on: 'note' }>) {
		const text = base.buffer?.();
		if (text === undefined || text === base.based || !notes.byId(base.pane.id)) return;
		this.applyDocBody(base.pane.id, text, 'edit');
		saves.set(base.pane.id, base.based, text);
		base.based = text;
	}

	#startVisit(base: Extract<InsertBase, { on: 'note' }>) {
		const h = noteHistory(base.pane.id);
		if (!h) return;
		const vim = prefs.vim === 'on';
		h.step(vim);
		if (base.block?.apart) base.below = h.depth;
		if (vim && !base.lineAt && h.text === base.body)
			base.lineAt = h.anchor(lineEnd(base.body, base.line), -1);
	}

	moveCursor(motion: Motion, count: number | null) {
		const p = this.focused();
		if (p?.type === 'note') {
			const targets = this.targetsOf(p);
			if (targets.length) p.cur = motionTarget(targets, p.cur, motion, count);
		} else if (p?.type === 'query') {
			const hits = this.hitsOf(p);
			p.cur = motionTarget(flatStops(hits.length + 1), this.queryCur(p, hits), motion, count);
		}
	}

	cursorStop(): number | null {
		const p = this.focused();
		if (p?.type === 'note') return Math.min(p.cur, Math.max(0, this.targetsOf(p).length - 1));
		if (p?.type === 'query') return this.queryCur(p);
		return null;
	}

	cursorTo(stop: number) {
		const p = this.focused();
		if (p?.type === 'note') {
			const targets = this.targetsOf(p);
			if (targets.length) this.#cursorAt(p, stop, targets);
		} else if (p?.type === 'query') {
			p.cur = Math.max(0, Math.min(stop, this.hitsOf(p).length));
		}
	}

	/** Fold lines must be remapped before the store updates. */
	applyDocBody(id: string, body: string, kind: WriteKind, at?: (l: number) => number | null) {
		const old = notes.byId(id)?.body;
		if (old === undefined || old === body) return;
		at ??= foldLineMap(diffChanged(old, body));
		const panes = this.#panesOn(id);
		for (const p of panes) {
			this.#setClosed(p, mapLines(p.closed, at));
			const last = p.lastBlock;
			const line = last ? at(last.line) : null;
			if (last && line !== last.line) p.lastBlock = line === null ? undefined : { ...last, line };
		}
		notes.patchLocal(id, body, kind);
		// callers that place the cursor do so after this returns
		for (const p of panes) this.#cursorAt(p, p.cur);
	}

	/** Call after the doc gives the store a body. */
	followDoc(id: string) {
		const s = this.#insertBase;
		const text = notes.byId(id)?.body;
		if (boundBlockOn(s, id) && text !== undefined && /\S/.test(s.body)) this.#follow(s, text);
	}

	/** On the user's typing this returns after the string comparisons,
	    which copy no text. Keep every copy below that return. */
	#follow(s: BoundBlock, text: string) {
		const blk = s.block;
		const [from, to, at, composing] = blk.range();
		const { head, tail, picture } = blk;
		const apart = blk.apart === true;
		const inner = text.length - tail.length;
		const fits = fitsAround(text, head, tail);
		const headLine = head.length === 0 ? 0 : text.lastIndexOf('\n', head.length - 1) + 1;
		const kept = apart
			? blankBetween(text, head.length, from) && blankBetween(text, to, inner)
			: headLine === from && to === inner;
		if (fits && kept) return;
		const whole =
			from < to &&
			(from === 0 || text[from - 1] === '\n') &&
			(to === text.length || text[to] === '\n');
		if (!apart && !whole) {
			// a new editor would end the composition and lose its text
			if (!composing) this.#openOn(s.pane, text, at);
			return;
		}
		if (!blk.shape) blk.shape = shapeOf(picture, apart);
		const shape = blk.shape;
		const region = regionOf(text, from, to, shape);
		const [start, end] = region;
		blk.head = text.slice(0, start);
		blk.tail = text.slice(end);
		const [a, b] = pictureRegion(picture, shape);
		const own = picture.body.slice(a, b);
		const line = blk.line;
		const next: Picture = {
			body: blk.head + own + blk.tail,
			line,
			lend: line + picture.lend - picture.line,
			caret: start,
			closed: []
		};
		if (!sameShape(shape, shapeOf(next, apart))) return;
		const added = newlines(own) - newlines(text, start, end);
		next.closed = foldsInto(s.pane.closed, text, region, added, shape);
		if (shape.of === 'item' && picture.closed.includes(picture.line)) next.closed.push(line);
		Object.assign(picture, next);
	}

	#openOn(p: NotePaneState, text: string, at: number) {
		const start = at === 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1;
		const end = text.indexOf('\n', at);
		if (!blankBetween(text, start, end < 0 ? text.length : end)) this.#openAt(p, at);
	}

	earlyEdits(id: string): { steps: number; bound: boolean } | null {
		if (!this.#panesOn(id).length) return null;
		const s = this.#insertBase;
		return {
			steps: this.#earlyPath(id).length,
			bound: s?.on === 'note' && s.pane.id === id && !!s.bound
		};
	}

	/** While a save is pending, the store's body is the undo tree's current state. */
	earlyLand(id: string): number | null {
		const body = notes.byId(id)?.body;
		const path = this.#earlyPath(id);
		if (body === undefined || !path.length) return null;
		let base = body;
		for (const n of [...path].reverse())
			for (let i = n.entries.length - 1; i >= 0; i--) base = applyBack(base, n.entries[i]!);
		const top = diffBodies(base, body)?.top;
		return top === undefined ? null : path[0]!.cursorBefore - top;
	}

	dropUndoTree(id: string) {
		this.#undoTrees.delete(id);
	}

	#earlyPath(id: string): UndoNode[] {
		const path: UndoNode[] = [];
		for (let n = this.#undoTrees.get(id)?.cur; n?.parent; n = n.parent) path.unshift(n);
		return path;
	}

	/**
	 * `final` marks a settled body, not a step on the way. `base` is the body the
	 * operation started from, for a caller that has applied part of it to the
	 * store. `from` is the body the caller has spliced into the doc; null makes
	 * the doc read `body` whole. `tracked` puts the write in the live doc's
	 * history as a user's edit.
	 */
	#writeBody(
		id: string,
		body: string,
		final: boolean,
		{ base, from, tracked = final }: { base?: string; from?: string | null; tracked?: boolean } = {}
	) {
		const old = notes.byId(id)?.body;
		if (old === undefined) return;
		this.applyDocBody(id, body, 'edit');
		// prune only a final body; an `o`/`O` splice can split a list so its parent
		// briefly folds nothing, and pruning then would open it for good
		if (final) this.#pruneFolds(id);
		if (spliceBody(id, body, from === null ? undefined : (from ?? base ?? old), tracked)) {
			// a save queued before the doc took over merges into it now
			if (saves.has(id)) void saves.drain();
			return;
		}
		if (final) {
			saves.set(id, base ?? old, body);
			void saves.drain();
		}
	}

	/** A same-length replacement can remove a parent and leave a stale fold
	    line, which would close the next foldable item on that line. */
	#pruneFolds(id: string) {
		const panes = this.#panesOn(id);
		if (!panes.length) return;
		const blocks = this.blocksOf(panes[0]!);
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- method-local, never escapes
		const folds = new Set(allFoldLines(blocks));
		for (const p of panes) {
			this.#setClosed(
				p,
				p.closed.filter((l) => folds.has(l))
			);
			this.#cursorAt(p, p.cur, this.targetsOf(p, blocks));
		}
	}

	/** `closed` is a $state array, and every reassignment re-runs the panes' effects
	    (NotePane scrolls the cursor into view). */
	#setClosed(pane: NotePaneState, next: number[]) {
		if (next.length !== pane.closed.length || next.some((l, i) => l !== pane.closed[i]))
			pane.closed = next;
	}

	#treeFor(id: string): UndoTree {
		let t = this.#undoTrees.get(id);
		if (!t) this.#undoTrees.set(id, (t = new UndoTree()));
		return t;
	}

	/** Cursor positions are source lines, not stop indices, since stop indices
	    change with folds and differ between panes. */
	#recordChange(
		p: NotePaneState,
		entries: UndoEntry[],
		lineBefore: number,
		visit?: { lineAt?: Anchor; below?: number },
		below = false
	) {
		if (!entries.length) return;
		const h = noteHistory(p.id);
		if (h) {
			// lines are offsets from the step's first changed line, which a walk
			// recovers from the undo's splices. A session that typed into the doc
			// records none, since its diff contains a peer's edits too.
			if (visit) {
				if (visit.lineAt && h.made) h.mark({ land: visit.lineAt });
				if (visit.below !== undefined) h.mark({ below: true }, visit.below);
			} else {
				const top = Math.min(...entries.map((e) => e.top));
				const closed = entries[0]!.closed ?? [];
				h.mark({
					closed: closed.map((l) => l - top),
					land: lineBefore - top,
					below: below || undefined
				});
			}
			h.step();
			this.#undoTrees.delete(p.id);
		} else {
			const node = this.#treeFor(p.id).commit(entries, lineBefore, this.targetAt(p)?.line ?? 0);
			if (below) node.below = true;
		}
		tour.edited(p.id, notes.byId(p.id)?.body ?? '');
	}

	/**
	 * Splices each renumbered marker on its own; one doc write of every marker
	 * can diff as a retype of the item text between them and overwrite
	 * concurrent edits there. The store takes all the markers as one apply that
	 * doesn't change the line count, so the fold remap keeps every fold.
	 */
	#writeRenumbered(
		p: NotePaneState,
		oldBody: string,
		edited: string,
		seam: number | Renumber[],
		from = oldBody
	): UndoEntry[] {
		const entries: UndoEntry[] = [];
		const first = diffBodies(oldBody, edited);
		if (first) {
			// after a bound session's exit the store differs from `oldBody`, so its
			// fold lines index a different body
			const at = foldLineMap(first);
			if (notes.byId(p.id)?.body === oldBody) first.closed = p.closed.filter((l) => at(l) === null);
			entries.push(first);
		}
		this.applyDocBody(p.id, edited, 'edit');
		const lines = edited.split('\n');
		// track the outer transaction; the history keeps its origin, not the inner splices'
		const held = asOneUpdate(
			p.id,
			() => {
				spliceBody(p.id, edited, from, true);
				let spliced = edited;
				for (const ch of typeof seam === 'number' ? renumberTail(edited, seam) : seam) {
					entries.push({ top: ch.line, oldLines: [lines[ch.line]!], newLines: [ch.text] });
					lines[ch.line] = ch.text;
					const next = lines.join('\n');
					spliceBody(p.id, next, spliced, true);
					spliced = next;
				}
				return spliced;
			},
			true
		);
		// `from` is what the doc or the save has, which a fallback extends
		this.#writeBody(p.id, held, true, { base: from, from: held });
		return entries;
	}

	undoAtCursor(count = 1) {
		const p = this.focused();
		const sel = this.#walkUndo(count, 'undo', p)?.sel;
		if (sel && p?.type === 'note') void selectSource(p, ...sel);
	}

	redoAtCursor(count = 1) {
		this.#walkUndo(count, 'redo');
	}

	/** Returns the caret offset of the last step walked, whether undoing it
	    took back a paragraph begun below the last block, and the selection
	    that an undone act on a selection had. */
	#walkUndo(
		count: number,
		dir: 'undo' | 'redo',
		p = this.focused()
	): { at: number; end?: number; below: boolean; sel?: [number, number] } | undefined {
		if (p?.type !== 'note') return;
		const h = noteHistory(p.id);
		// drop the undo tree once the doc is live, since its lines aren't the doc's
		if (h) {
			this.#undoTrees.delete(p.id);
			return this.#walkHistory(h, p, count, dir);
		}
		const tree = this.#undoTrees.get(p.id);
		if (!tree) return;
		const note = notes.byId(p.id);
		if (!note) return;
		// splice each entry on its own. A line-count change must reach the store
		// alone, and each node ends a batch; one apply for `2u` would collapse
		// folds that `u u` keeps.
		let body = note.body;
		let synced = body;
		const apply = () => {
			if (synced === body) return;
			this.applyDocBody(p.id, body, 'edit');
			synced = body;
		};
		const step = (e: UndoEntry) => {
			const resize = e.oldLines.length !== e.newLines.length;
			if (resize) apply();
			const was = body;
			body = dir === 'undo' ? applyBack(body, e) : applyForward(body, e);
			spliceBody(p.id, body, was, false);
			if (resize) apply();
			if (dir === 'undo' && e.closed)
				this.#setClosed(p, [...p.closed, ...e.closed.filter((l) => !p.closed.includes(l))]);
		};
		const last = asOneUpdate(p.id, () => {
			let walked: UndoNode | null = null;
			for (let n = 0; n < count; n++) {
				const node = dir === 'undo' ? tree.undo() : tree.redo();
				if (!node) break;
				if (dir === 'undo')
					for (let i = node.entries.length - 1; i >= 0; i--) step(node.entries[i]!);
				else for (const e of node.entries) step(e);
				apply();
				walked = node;
			}
			return walked;
		});
		if (!last) return;
		// the doc has the body; this prunes folds and makes the fallback save
		this.#writeBody(p.id, body, true, { base: note.body, from: body, tracked: false });
		this.#landOnLine(p, dir === 'undo' ? last.cursorBefore : last.cursorAfter);
		const at = this.#caretOf(p, last, dir);
		if (at === undefined) return;
		const back = dir === 'undo';
		const end = back && last.selEnd ? this.#offsetAt(p, ...last.selEnd) : undefined;
		return { at, below: back && !!last.below, sel: end === undefined ? undefined : [at, end] };
	}

	#walkHistory(h: NoteHistory, p: NotePaneState, count: number, dir: 'undo' | 'redo') {
		if (!(dir === 'undo' ? h.canUndo : h.canRedo)) return;
		flushStore(p.id);
		let text = h.text;
		// a pending save can leave the store behind the doc, so apply the doc's text first
		this.applyDocBody(p.id, text, 'edit');
		const moves: LineMove[] = [];
		let shut: number[] = [];
		let step: LineMove[] = [];
		let last: Walked | null = null;
		for (let n = 0; n < count; n++) {
			const w = h.walk(dir);
			if (!w) break;
			step = spliceMoves(text, w.edits);
			// #recordChange recorded them as offsets from the step's first changed line
			const top = step[0]?.top ?? 0;
			const taken = w.closed.map((l) => top + l);
			for (const m of step) if (m.cut || m.delta) moves.push(m);
			shut = mapLines(shut, (l) => moveLine(step, l));
			shut.push(...taken.filter((l) => !shut.includes(l)));
			text = w.text;
			last = w;
		}
		if (!last) return;
		this.applyDocBody(p.id, text, 'edit', (l) => moveLine(moves, l));
		flushStore(p.id);
		this.#setClosed(p, [...p.closed, ...shut.filter((l) => !p.closed.includes(l))]);
		this.#pruneFolds(p.id);
		const top = step[0]?.top ?? 0;
		const lines = text.split('\n');
		let row = top;
		if (last.land && 'at' in last.land) row = lineCol(text, last.land.at)[0];
		else if (last.land) row = top + last.land.line;
		else while (row < lines.length - 1 && !lines[row]!.trim()) row++;
		const oneLine = step.length > 0 && step.every((m) => m.top === top && !m.cut && !m.delta);
		this.#landOnLine(p, row);
		const body = notes.byId(p.id)?.body ?? '';
		const at = last.caret ?? (oneLine ? last.end : lineStart(body, row));
		const sel: [number, number] | undefined =
			last.caret !== null && last.selEnd !== null ? [last.caret, last.selEnd] : undefined;
		return { at, end: last.end, below: last.below, sel };
	}

	#stamp(p: NotePaneState, top: UndoNode, body: string, caret: number) {
		const node = this.#treeFor(p.id).cur;
		const s = this.#insertBase;
		if (node === top || s?.on !== 'note') return;
		[node.cursorBefore, node.colBefore] = lineCol(body, caret);
		[node.cursorAfter, node.colAfter] = lineCol(s.body, s.caret);
	}

	#caretOf(p: NotePaneState, node: UndoNode, dir: 'undo' | 'redo'): number | undefined {
		const body = notes.byId(p.id)?.body;
		const first = node.entries[0];
		if (body === undefined || !first) return;
		const back = dir === 'undo';
		const col = back ? node.colBefore : node.colAfter;
		// undoing a change that only added lines doesn't leave any text for the caret
		const added = back && !first.oldLines.length;
		const [line, at] =
			col !== undefined
				? [back ? node.cursorBefore : node.cursorAfter, col]
				: added
					? [node.cursorBefore, Infinity]
					: changeEnd(first, dir);
		return this.#offsetAt(p, line, at);
	}

	#offsetAt(p: NotePaneState, line: number, col: number): number | undefined {
		const body = notes.byId(p.id)?.body;
		if (body === undefined) return;
		const start = lineStart(body, line);
		const end = body.indexOf('\n', start);
		return Math.min(start + col, end < 0 ? body.length : end);
	}

	#openAt(p: NotePaneState, caret: number, anchor?: number) {
		const body = notes.byId(p.id)?.body ?? '';
		const row = lineCol(body, caret)[0];
		const targets = this.targetsOf(p);
		// a blank note has no target, and editBlock opens its line 0
		const target = targets.findLast((t) => t.line <= row) ?? targets[0];
		this.editBlock(p, target?.line ?? 0, caret, { anchor });
	}

	/**
	 * `inner` is the range's source lines, with a closed fold's whole
	 * subtree. `d` widens it to `blockSpan`, so a deleted paragraph also takes
	 * the blank lines after it, which aren't cursor stops. `c` must not widen,
	 * or the replacement text would join the paragraph below.
	 */
	operate(op: Operator, motion: OpMotion, count: number | null) {
		const s = this.#spanOf(motion, count);
		if (!s) return;
		if (op === '>' || op === '<') return this.#shift(s, op === '>' ? 1 : -1, motion, count);
		const { p, note, lines, inner, range, line } = s;
		const cut = trimBlankEdges(lines.slice(inner.start, inner.end + 1));
		this.register = cut;
		if (op === 'y') {
			p.cur = range.from;
			return;
		}
		// `c` records the line the change starts at; after `cb` or `ck` the
		// cursor's line is gone, and insert mode opens on that line
		if (op === 'c') return this.#change(p, note.body, inner, range.from, motion, count);
		const span = blockSpan(lines, inner);
		const body = deleteLines(note.body, span);
		const entries = this.#writeRenumbered(p, note.body, body, span.start);
		this.#cursorAt(p, range.from);
		const landed = this.targetAt(p);
		const after = notes.byId(p.id);
		if (after)
			this.#lastCut = {
				id: p.id,
				before: note.body,
				after: after.body,
				line: landed?.line ?? null,
				tail: !landed || range.from > p.cur,
				firstLine: inner.start,
				gap: span.end - span.start + 1 - cut.length,
				register: cut
			};
		this.#recordChange(p, entries, line);
		this.lastChange = { kind: 'delete', motion, count };
	}

	/** An indent can move the span under a closed parent, and a dedent can move
	    the item below the span under a closed fold in it. Either would hide that
	    item, so the fold opens. */
	#shift(s: OpSpan, dir: 1 | -1, motion: OpMotion, count: number | null) {
		const { p, note, blocks, inner, line } = s;
		const span = subtreeSpan(blocks, s.lines, inner);
		const body = shiftLines(blocks, note.body, span, dir);
		if (body === note.body) return;
		const entries = this.#writeRenumbered(p, note.body, body, renumberShift(note.body, body));
		const nested = dir > 0 ? span.start : span.end + 1;
		const fold = foldableAncestor(this.blocksOf(p), nested);
		// open it in every pane on the note, since each shows the same item behind it
		if (fold !== null)
			for (const q of this.#panesOn(p.id))
				if (q.closed.includes(fold)) q.closed = q.closed.filter((f) => f !== fold);
		const idx = this.targetsOf(p).findIndex((t) => t.line === line);
		if (idx >= 0) p.cur = idx;
		this.#recordChange(p, entries, line);
		this.lastChange = { kind: 'shift', dir, motion, count };
	}

	/** `M` is measured here, not in keys.ts, so that `.` measures the window it
	    replays into. */
	#spanOf(motion: OpMotion, count: number | null): OpSpan | null {
		const s = this.#cursorNote();
		if (!s?.target) return null;
		const { p, note, blocks, targets } = s;
		const cur = Math.min(p.cur, targets.length - 1);
		let m: OperatorMotion = motion as OperatorMotion;
		let n = count;
		if (motion === 'M') {
			const stop = this.middleStop?.() ?? null;
			if (stop === null) return null;
			m = 'gg';
			n = stop + 1;
		}
		const range = operatorRange(targets, cur, m, n);
		if (!range) return null;
		const isClosed = (foldLine: number) => p.closed.includes(foldLine);
		const inner: LineRange = {
			start: targetRange(blocks, targets[range.from]!, isClosed).start,
			end: targetRange(blocks, targets[range.to]!, isClosed).end
		};
		return {
			p,
			note,
			blocks,
			line: targets[cur]!.line,
			range,
			inner,
			lines: note.body.split('\n')
		};
	}

	/** The delete and the typing are one undo unit, so exitEditor makes the
	    commit and the undo entry. */
	#change(
		p: NotePaneState,
		oldBody: string,
		inner: LineRange,
		from: number,
		motion: OpMotion,
		count: number | null
	) {
		const lines = oldBody.split('\n');
		const prefix = listPrefix(lines[inner.start] ?? '');
		const editFrom = lineStart(oldBody, inner.start);
		const editTo = editFrom + lines.slice(inner.start, inner.end + 1).join('\n').length;
		lines.splice(inner.start, inner.end - inner.start + 1, prefix);
		const spliced = lines.join('\n');
		this.#beginInsert({
			on: 'note',
			pane: p,
			caret: editFrom + prefix.length,
			seed: { doc: oldBody, edit: { from: editFrom, to: editTo, insert: prefix } },
			body: oldBody,
			based: oldBody,
			line: inner.start,
			land: inner.start,
			how: 'c',
			motion,
			count,
			repeat: { start: inner.start, spliced }
		});
		// a non-list block leaves a blank line, which isn't a cursor stop;
		// exitEditor finds the stop again once the typed text restores one
		this.#cursorAt(p, from);
	}

	pasteLines(before: boolean, count = 1) {
		if (!this.register?.length) return;
		const s = this.#cursorNote();
		if (!s) return;
		const { p, note, blocks, target } = s;
		const c = this.#lastCut;
		const cut =
			count === 1 &&
			c?.id === p.id &&
			c.after === note.body &&
			c.line === (target?.line ?? null) &&
			c.register === this.register
				? c
				: null;
		let edit: { body: string; firstLine: number };
		if (cut && (before || cut.tail)) edit = { body: cut.before, firstLine: cut.firstLine };
		else if (!target) edit = pasteAt(note.body, 0, this.register, count);
		else {
			const end = contentEnd(blocks, target);
			// after `ddp`, the blank lines that were between the cut and this stop go
			// between this stop and the cut
			const lead = cut ? Array<string>(cut.gap).fill('') : [];
			const at = before ? target.line : cut ? end + 1 : pasteBelow(note.body.split('\n'), end);
			const r = pasteAt(note.body, at, lead.concat(this.register), count);
			edit = { body: r.body, firstLine: r.firstLine + lead.length };
		}
		const lineBefore = target?.line ?? 0;
		const { body, firstLine } = edit;
		// `seam` is the first pasted line, so pasted items renumber into the
		// destination list along with the tail
		const entries = this.#writeRenumbered(p, note.body, body, firstLine);
		const idx = this.targetsOf(p).findIndex((t) => t.line === firstLine);
		if (idx >= 0) p.cur = idx;
		this.#recordChange(p, entries, lineBefore);
		this.lastChange = { kind: 'paste', before, count };
	}

	/** `line` is a line of the body that `pane` draws, which with a block open is
	    the picture's body. An open session on the note commits first, since its
	    exit would write over this. */
	insertLinesAfter(pane: NotePaneState, line: number | null, text: string): number | null {
		const s = this.#insertBase;
		const open = s?.on === 'note' && s.pane.id === pane.id ? s : null;
		const drawn =
			open?.pane === pane && open.block ? open.block.picture.body : notes.byId(pane.id)?.body;
		if (open) this.commitEditor();
		const note = notes.byId(pane.id);
		if (!note) return null;
		if (line !== null && drawn !== undefined && drawn !== note.body)
			line = foldLineMap(diffChanged(drawn, note.body))(line);
		const blocks = this.blocksOf(pane);
		const lines = note.body.split('\n');
		const target = this.targetsOf(pane, blocks).find((t) => t.line === line);
		const at =
			line === null
				? lines.length - (lines.at(-1) === '' ? 1 : 0)
				: pasteBelow(lines, target ? contentEnd(blocks, target) : line);
		const added = text.split('\n');
		const { body, firstLine } = pasteAt(note.body, at, added);
		const lineBefore = this.targetAt(pane)?.line ?? 0;
		this.#recordChange(pane, this.#writeRenumbered(pane, note.body, body, firstLine), lineBefore);
		return firstLine + added.length - 1;
	}

	followAtCursor(replace = false) {
		const target = this.#cursorNote()?.target;
		const link = target && firstLink(target.inline);
		if (!link) return;
		if (link.kind === 'link') this.followTitle(link.title, replace);
		else openExternal(link.href);
	}

	toggleFold(pane: NotePaneState, foldLine: number) {
		const { closed } = pane;
		this.#setFolds(
			pane,
			closed.includes(foldLine) ? closed.filter((f) => f !== foldLine) : [...closed, foldLine]
		);
	}

	/** The cursor stays on its line, or moves to the item that now hides it. */
	#setFolds(pane: NotePaneState, closed: number[], blocks = this.blocksOf(pane)) {
		const line = this.targetAt(pane, this.targetsOf(pane, blocks))?.line ?? 0;
		pane.closed = closed;
		const stop = this.targetsOf(pane, blocks).findLastIndex((t) => t.line <= line);
		pane.cur = Math.max(0, stop);
	}

	foldAtCursor() {
		const s = this.#cursorNote();
		if (!s?.target) return;
		const line = s.target.foldLine ?? foldableAncestor(s.blocks, s.target.line);
		if (line !== null) this.toggleFold(s.p, line);
	}

	toggleTreeAtCursor() {
		const s = this.#cursorNote();
		if (!s?.target) return;
		const { p, blocks, target } = s;
		const line = target.foldLine ?? foldableAncestor(blocks, target.line);
		if (line === null) return;
		const folds = subtreeFoldLines(blocks, line);
		const anyClosed = folds.some((f) => p.closed.includes(f));
		this.#setFolds(
			p,
			anyClosed ? p.closed.filter((f) => !folds.includes(f)) : [...p.closed, ...folds],
			blocks
		);
	}

	foldAllAtFocus() {
		const p = this.focused();
		if (p?.type !== 'note') return;
		const blocks = this.blocksOf(p);
		const folds = allFoldLines(blocks);
		if (!folds.length) return;
		this.#setFolds(p, folds.some((f) => p.closed.includes(f)) ? [] : folds, blocks);
	}

	/** The cursor's stop sets the direction, so a mixed range ends uniform. No
	    toggle adds or removes a line, so each stop's lines stay valid. */
	toggleDoneAtCursor(count = 1) {
		const s = this.#cursorNote();
		if (!s?.target) return;
		const { p, note, targets, target } = s;
		const done = isDone(note.body, target.line, target.lend);
		const from = Math.min(p.cur, targets.length - 1);
		let body = note.body;
		for (const t of targets.slice(from, from + count))
			if (isDone(body, t.line, t.lend) === done) body = toggleTodoOrStrike(body, t.line, t.lend);
		// a write of an unchanged body would bump updated_at
		if (body === note.body) return;
		this.#writeBody(p.id, body, true);
		this.#recordChange(p, [diffChanged(note.body, body)], target.line);
		this.lastChange = { kind: 'todo', count };
	}

	/** `u` restores the line but doesn't delete the created note. After a failed
	    create, `;n` on the line again retries it. */
	promoteAtCursor() {
		const s = this.#cursorNote();
		if (!s?.target) return;
		const { p, note, target } = s;
		const promo = promoteLine(note.body, target.line, target.lend);
		if (promo === 'banned') {
			notice.flash(TITLE_CHARS_NOTICE);
			return;
		}
		if (!promo) return;
		if (promo.body !== note.body) {
			this.#writeBody(p.id, promo.body, true);
			this.#recordChange(p, [diffChanged(note.body, promo.body)], target.line);
			this.lastChange = { kind: 'promote' };
		}
		// the title must be the line's text, spacing included, since the link
		// written above resolves against this string
		const { title } = promo;
		const known = notes.byTitle(title);
		if (known) return this.openBeside(known.id);
		// a note this client doesn't have may have the title; the REST create
		// then returns that note
		const made =
			note.private || notes.form(p.id) !== 'plain'
				? createPrivate(title, p.id)
				: notes.create({ title });
		void made.then((made) => this.openBeside(made.id)).catch(surfaceError("couldn't create note"));
	}

	/** Whether moving the focus is safe. Otherwise setFocus would close an
	    editor or a title field the user is typing into, or clear a half-typed
	    command. */
	#idle(): boolean {
		const from = this.focused();
		return (
			!this.#insertBase &&
			!this.surface &&
			!this.overlay &&
			this.grammar.state.at === 'idle' &&
			(from?.type !== 'note' || from.given === undefined)
		);
	}

	openBeside(id: string) {
		if (this.#panesOn(id).length) return;
		// with no pane, inserting one would leave keyboard input on the rail
		// while the pane looks focused
		if (!this.panes.length) return this.openNote(id);
		const idx = this.#insertPane({ type: 'note', id, cur: 0, closed: [] });
		const k = computeK(this.stackW, this.panes.length);
		// the window always contains the focus, so one pane wide it can show the
		// new note only by moving the focus there
		if (k === 1 && this.#idle()) return this.setFocus(idx);
		this.clampWs(Math.max(this.ws, idx - k + 1));
	}

	/** A link that waited on the corpus can find its note's pane open (a held
	    pane put back). */
	openWaited(id: string) {
		const on = this.#panesOn(id)[0];
		if (!on) return this.openBeside(id);
		const idx = this.panes.indexOf(on);
		const k = computeK(this.stackW, this.panes.length);
		this.clampWs(idx < this.ws ? idx : Math.max(this.ws, idx - k + 1));
		if ((idx < this.ws || idx >= this.ws + k) && this.#idle()) this.setFocus(idx);
	}

	/** `o` opens a line after the block's whole content, its subtree included,
	    open or closed; a line between a parent and its children would reparent
	    them. */
	enterInsert(kind: DirectInsert) {
		const focused = this.focused();
		if (focused?.type === 'query') return this.#enterQueryInsert(focused, kind);
		const s = this.#cursorNote();
		if (!s) return;
		const { p, note, blocks, target } = s;
		// a mouse or touch entry can leave key grammar armed
		this.grammar.clear();
		// captured before o/O splice their newline: the body exitEditor rolls
		// back to if the session is abandoned
		const baseBody = note.body;
		const line = target?.line ?? 0;
		let caret = 0;
		let land = line;
		let spliced: string | null = null;
		let seed: InsertSeed | undefined;
		if (target) {
			const lines = baseBody.split('\n');
			const startOf = (n: number) => lineStart(baseBody, n);
			const endOf = (n: number) => startOf(n) + (lines[n]?.length ?? 0);
			// following siblings keep stale ordinals until Esc renumbers them
			const anchor = lines[Math.min(line, lines.length - 1)] ?? '';
			const marker = kind === 'o' || kind === 'O' ? nextMarker(anchor, kind) : listPrefix(anchor);
			if (kind === 'o') {
				const below = Math.min(contentEnd(blocks, target), lines.length - 1);
				const end = endOf(below);
				spliced = baseBody.slice(0, end) + '\n' + marker + baseBody.slice(end);
				seed = { doc: baseBody, edit: { from: end, to: end, insert: '\n' + marker } };
				caret = end + 1 + marker.length;
				land = below + 1;
			} else if (kind === 'O') {
				const start = startOf(Math.min(line, lines.length - 1));
				spliced = baseBody.slice(0, start) + marker + '\n' + baseBody.slice(start);
				seed = { doc: baseBody, edit: { from: start, to: start, insert: marker + '\n' } };
				caret = start + marker.length;
			} else if (kind === 'A') {
				caret = endOf(Math.min(target.lend, lines.length - 1));
			} else {
				// `i` starts past a list item's marker, or the first character typed
				// would break the list
				caret = startOf(Math.min(line, lines.length - 1)) + marker.length;
			}
		}
		this.#beginInsert({
			on: 'note',
			pane: p,
			caret,
			seed,
			body: baseBody,
			based: baseBody,
			line,
			land,
			how: kind,
			repeat: spliced === null ? null : { start: land, spliced }
		});
	}

	#enterQueryInsert(p: QueryPaneState, kind: DirectInsert) {
		if ((kind === 'i' || kind === 'A') && this.queryCur(p) === 0) {
			this.grammar.clear();
			this.#beginInsert({ on: 'query', pane: p, caret: kind === 'A' ? p.q.length : 0 });
		}
	}

	/** The caret goes at doc offset `caret` or at `enter`'s row and column, with
	    `anchor` to `caret` selected when `anchor` is given. An open session
	    commits first, so a block switch is two undo units. */
	editBlock(
		pane: NotePaneState,
		line: number,
		caret: number,
		opened: Pick<OpenedBlock, 'enter' | 'anchor' | 'then'> = {}
	) {
		const note = this.#releaseFor(pane);
		const target = this.targetsOf(pane).find((t) => t.line === line);
		const blank = note && line === 0 && this.blocksOf(pane).length === 0;
		const lend = target?.lend ?? (blank ? note.body.split('\n').length - 1 : null);
		if (!note || lend === null) return;
		this.#openBlock(pane, note.body, caret, { line, lend, ...opened });
	}

	/** The editor writes the blank lines around the new paragraph with its first
	    input. */
	appendBlock(pane: NotePaneState, at?: number) {
		const body = this.#releaseFor(pane)?.body;
		if (body === undefined) return;
		if (!this.blocksOf(pane).length) return this.editBlock(pane, 0, 0);
		if (at === undefined || !body.slice(at).trim()) at = body.length;
		const line = lineCol(body, at)[0] + leadOf(body.slice(0, at)).length;
		this.#openBlock(pane, body, at, { line, lend: line, apart: true, blank: true });
	}

	#releaseFor(pane: NotePaneState): Note | undefined {
		this.focusPane(pane);
		this.commitEditor();
		return notes.byId(pane.id);
	}

	#openBlock(pane: NotePaneState, body: string, caret: number, opened: OpenedBlock) {
		const { from, to } = opened.apart ? { from: caret, to: caret } : blockBounds(body, opened);
		const { line, lend } = opened;
		this.#beginInsert({
			on: 'note',
			pane,
			caret,
			body,
			based: body,
			line,
			land: line,
			how: 'i',
			repeat: null,
			block: {
				...opened,
				picture: { body, line, lend, caret, closed: [...pane.closed] },
				head: body.slice(0, from),
				tail: body.slice(to)
			}
		});
	}

	/** Call when the editor's text grows a line or a remote edit above moves the
	    block. The pane skips the rendered blocks the host shows. */
	setBlockRange(session: InsertSession, line: number, lend: number, blank = false) {
		const b = this.#insertBase;
		if (b !== session || b.on !== 'note' || !b.block) return;
		b.block.line = line;
		b.block.lend = lend;
		b.land = line;
		b.block.blank = blank || undefined;
	}

	/** A host torn down after a newer session opened on the same pane must not
	    commit into it. */
	exitSessionOf(session: InsertSession, text: string | null) {
		if (this.#insertBase !== session) return;
		this.exitEditor(text);
	}

	/**
	 * The editor has the whole doc but shows one block, and the rendered blocks
	 * around it come from the store's parse, so an intent that edits the body
	 * commits the session, edits the body as reader mode would, and opens a new
	 * session where the caret goes. `body` is the editor's text at the keystroke.
	 */
	blockIntent(session: InsertSession, intent: BlockIntent, body: string) {
		const s = this.#insertBase;
		if (s !== session || s.on !== 'note' || !s.block) return;
		const p = s.pane;
		const top = this.#treeFor(p.id).cur;
		const h = noteHistory(p.id);
		if (intent.kind === 'history') {
			const back = intent.dir === 'undo';
			if (!(h ? (back ? h.canUndo : h.canRedo) : back ? top.parent : top.curChild >= 0)) return;
			this.exitEditor(body);
			const walked = this.#walkUndo(1, intent.dir, p);
			this.lastChange = null;
			if (walked?.sel) return void selectSource(p, ...walked.sel);
			const now = notes.byId(p.id)?.body ?? '';
			// #openAt would put the editor on the block above
			const tail = now
				.slice(walked ? (walked.end ?? walked.at) : lineStart(now, s.block.line - 1))
				.trim();
			if (now.trim() && !tail && (walked ? walked.below : s.block.apart))
				return this.appendBlock(p);
			const b = blockBounds(now, s.block);
			this.#openAt(p, walked?.at ?? b.from + b.prefix + intent.at);
			return;
		}
		if (intent.kind === 'select') return this.#selectOut(p, body, intent);
		const { line, blank } = s.block;
		const blocks = parseBlocks(body);
		const targets = this.targetsOf(p, blocks);
		const lines = body.split('\n');
		const bare = s.block.lend === line && !lines[line]?.trim();
		// a new block has no target until it has text, and an open block with no text acts as one
		const fresh =
			(s.block.apart === true || bare) && (blank || !targets.some((t) => t.line === line));
		// the block above a new block ends two lines up
		const idx = fresh
			? targets.filter((t) => t.line < line - 1).length
			: targets.findIndex((t) => t.line === line);
		const target: CursorTarget | undefined = fresh
			? { line, lend: line, inline: [], foldLine: null, depth: 0 }
			: targets[idx];
		if (!target) return;
		if (fresh && intent.kind === 'backspace') intent = { kind: 'leave', dir: 'left', x: 0 };
		const prefix = blank ? '' : listPrefix(lines[line] ?? '');
		const text = prefix
			? lines[line]!.slice(prefix.length)
			: lines.slice(line, target.lend + 1).join('\n');
		const empty = !text.trim() || (prefix !== '' && emptyBox(text));
		const reopen = (at: number, offset: number) => {
			const after = notes.byId(p.id)?.body ?? body;
			const b = blockBounds(after, { line: at, lend: at });
			this.editBlock(p, at, b.from + b.prefix + offset);
		};
		const own = blockBounds(body, target);
		let before: Anchor | undefined;
		/** Call it while the doc's text is `body`. */
		const begin = (at: number) => (before = h?.anchor(own.from + own.prefix + at));
		/** Call after the edit and the reopen. */
		const stamp = (at: number) => {
			const ns = this.#insertBase;
			if (!h) this.#stamp(p, top, body, own.from + own.prefix + at);
			else if (ns?.on === 'note') h.mark({ before, after: ns.caret });
		};
		const drop = (at: number, then: (next: string) => void) => {
			this.exitEditor(body);
			begin(at);
			const next = deleteBlock(body, target);
			this.#recordChange(p, this.#writeRenumbered(p, body, next, line), line);
			this.lastChange = null;
			then(next);
			stamp(at);
		};
		const outdent = (at: number) => {
			this.exitEditor(body);
			begin(at);
			p.cur = idx;
			this.operate('<', 'line', null);
			this.lastChange = null;
			reopen(line, at);
			stamp(at);
		};
		const prev = targets[idx - 1];
		// in an empty box the caret is past the box, so pass text.length, not 0
		const up = () =>
			drop(text.length, (next) => {
				if (prev) this.editBlock(p, prev.line, blockBounds(next, prev).to);
			});
		/** The end of the last line with text above the block, or 0. */
		const endAbove = () => {
			let last = line - 1;
			while (last >= 0 && !lines[last]!.trim()) last--;
			return last < 0 ? 0 : lineStart(body, last) + lines[last]!.length;
		};
		const leaveList = () => {
			if (target.depth > 0) {
				const below = lines.slice(line + 1).find((l) => l.trim());
				const span = subtreeSpan(blocks, lines, { start: line, end: line });
				// an outdented item would become the parent of the siblings below it
				const stays =
					(below !== undefined && (listDepth(below) ?? -1) >= target.depth) ||
					shiftLines(blocks, body, span, -1) === body;
				return stays ? up() : outdent(text.length);
			}
			const above = endAbove();
			drop(text.length, (next) => {
				if (above || !next.trim()) return this.appendBlock(p, above);
				const first = this.targetsOf(p)[0];
				if (first) reopen(first.line, 0);
			});
		};
		const leaves = prefix !== '' && empty && target.foldLine === null;
		const parent =
			target.foldLine === null ? null : p.closed.includes(target.foldLine) ? 'closed' : 'open';
		/** False, with nothing done, where the block can't take kind `to`. */
		const retype = (to: BlockKind, at: number): boolean => {
			const next = setBlockKind(blank ? setApart(body, line) : body, target, to, at);
			// an empty paragraph isn't a block, except a new one at the note's end
			if (!next && empty && !fresh && !body.slice(own.to).trim()) {
				drop(at, () => this.appendBlock(p));
				return true;
			}
			// the line can parse alone and not start a block, as under an open fence
			if (!next || !this.targetsOf(p, parseBlocks(next.body)).some((t) => t.line === next.line))
				return false;
			this.exitEditor(body);
			begin(at);
			const entries = this.#writeRenumbered(p, body, next.body, next.line);
			this.#recordChange(p, entries, line, undefined, fresh);
			this.lastChange = null;
			reopen(next.line, next.at);
			stamp(at);
			return true;
		};
		switch (intent.kind) {
			case 'marker': {
				const src = lines[line] ?? '';
				const one = s.block.lend === line;
				if (one && prefix && src.slice(0, intent.at) === prefix) {
					this.exitEditor(body);
					reopen(line, 0);
					return;
				}
				const box = src.slice(prefix.length, intent.at);
				const next = lines.slice();
				next[line] = `${prefix || '- '}[ ] ${src.slice(intent.at)}`;
				const done = next.join('\n');
				// an item's `[ ] ` is a box
				const boxed = box === '[] ' || (box === '[ ] ' && !prefix);
				const todo =
					one && boxed && this.targetsOf(p, parseBlocks(done)).some((t) => t.line === line);
				if (todo) {
					this.exitEditor(body);
					begin(intent.at - prefix.length);
					const entries = this.#writeRenumbered(p, body, done, line);
					this.#recordChange(p, entries, line, undefined, fresh);
					this.lastChange = null;
					reopen(line, 4);
					stamp(intent.at - prefix.length);
				}
				return;
			}
			case 'leave': {
				const back = intent.dir === 'up' || intent.dir === 'left';
				const to = targets[idx + (back ? -1 : fresh ? 0 : 1)];
				if (!to) return;
				this.exitEditor(body);
				const b = blockBounds(body, to);
				const enter =
					intent.dir === 'up' || intent.dir === 'down'
						? { x: intent.x, edge: intent.dir === 'up' ? ('bottom' as const) : ('top' as const) }
						: undefined;
				this.editBlock(p, to.line, back ? b.to : b.from + b.prefix, { enter });
				return;
			}
			case 'enter': {
				if (blank) return;
				if (leaves) return leaveList();
				// a paste can leave the session's lines wider than the first block
				const span = { line, lend: Math.max(target.lend, s.block.lend) };
				const quote = !prefix && QUOTE_RE.test(lines[line]!);
				const at = quote && intent.at <= syntaxEnd(text) ? 0 : intent.at;
				const item = prefix ? splitItem(body, line, at, parent) : null;
				const split = item ?? splitBlock(body, span, at);
				this.exitEditor(body);
				if (!split) return this.appendBlock(p, endAbove());
				if ('end' in split) return this.appendBlock(p, split.end);
				begin(intent.at);
				const entries = this.#writeRenumbered(p, body, split.body, split.line);
				this.#recordChange(p, entries, line);
				this.lastChange = null;
				reopen(split.line, item?.at ?? 0);
				stamp(intent.at);
				return;
			}
			case 'paste': {
				const next = prefix ? pasteLines(body, line, intent.at, intent.text, parent) : null;
				if (!next) return;
				this.exitEditor(body);
				begin(intent.at);
				this.#recordChange(p, this.#writeRenumbered(p, body, next.body, next.seam), line);
				this.lastChange = null;
				reopen(next.line, next.at);
				stamp(intent.at);
				return;
			}
			case 'shift': {
				// a shift that changes nothing keeps the session; ending it would
				// reopen the same line
				const dir = intent.dir;
				const span = subtreeSpan(blocks, lines, { start: line, end: line });
				if (!prefix || shiftLines(blocks, body, span, dir) === body) return;
				this.exitEditor(body);
				begin(intent.at);
				p.cur = idx;
				this.operate(dir > 0 ? '>' : '<', 'line', null);
				this.lastChange = null;
				reopen(line, intent.at);
				stamp(intent.at);
				return;
			}
			case 'block':
				retype(intent.to, intent.at);
				return;
			case 'backspace': {
				if (leaves) return leaveList();
				if (empty) return up();
				if (prefix && target.depth > 0) return outdent(0);
				if (prefix && retype('p', 0)) return;
				const kind = prefix
					? 'item'
					: (blocks.find((b) => b.kind !== 'list' && b.line === line)?.kind ?? 'p');
				if (kind === 'h' || kind === 'quote') {
					const bare = !text
						.slice(syntaxEnd(text))
						.replace(/^ {0,3}> ?/gm, '')
						.trim();
					if (bare) up();
					else retype('p', 0);
					return;
				}
				const joins = kind === 'item' || kind === 'p';
				if (!joins || !prev || !joinable(blocks, prev)) return;
				this.exitEditor(body);
				begin(0);
				const joined = joinBlocks(body, target, prev);
				const shut = this.#panesOn(p.id).filter((q) => q.closed.includes(line));
				const entries = this.#writeRenumbered(p, body, joined.body, line);
				// a closed block's children are now under the joined line, so close that line too
				if (shut.length && allFoldLines(this.blocksOf(p)).includes(prev.line))
					for (const q of shut)
						if (!q.closed.includes(prev.line)) this.#setClosed(q, [...q.closed, prev.line]);
				this.#recordChange(p, entries, line);
				this.lastChange = null;
				this.editBlock(p, prev.line, joined.caret);
				stamp(0);
				return;
			}
			case 'jump': {
				this.exitEditor(body);
				const all = this.targetsOf(p);
				const to = intent.to === 'first' ? all[0] : all.at(-1);
				if (!to) return;
				const b = blockBounds(notes.byId(p.id)?.body ?? body, to);
				this.editBlock(p, to.line, intent.to === 'first' ? b.from + b.prefix : b.to);
				return;
			}
			// the pane handles it, since it scrolls the pane
			case 'page':
				return;
			case 'move': {
				const next = fresh ? null : moveBlock(body, blocks, line, intent.dir);
				if (!next) return;
				this.exitEditor(body);
				begin(intent.at);
				const panes = this.#panesOn(p.id);
				const shut = panes.map((q) => [...q.closed]);
				const entries = this.#writeRenumbered(p, body, next.body, next.line);
				// the write's fold remap diffs a swap as text changed in place
				panes.forEach((q, i) => this.#setClosed(q, mapLines(shut[i]!, next.map)));
				const swap = entries.shift();
				if (swap) {
					// as an insert and a cut, an undo or redo drops the fold lines inside the
					// swap; kept in place, they would close the sibling's fold
					const end = swap.top + swap.oldLines.length;
					const closed = shut[panes.indexOf(p)]!.filter((l) => l >= swap.top && l < end);
					const cut = { ...swap, top: swap.top + swap.newLines.length, newLines: [] };
					entries.unshift({ top: swap.top, oldLines: [], newLines: swap.newLines, closed }, cut);
				}
				this.#recordChange(p, entries, line);
				this.lastChange = null;
				reopen(next.line, intent.at);
				stamp(intent.at);
				return;
			}
		}
	}

	toggleCheckboxAt(pane: NotePaneState, line: number) {
		const note = notes.byId(pane.id);
		if (!note) return;
		const body = toggleCheckbox(note.body, line);
		if (body === note.body) return;
		this.#writeBody(pane.id, body, true);
		this.#recordChange(pane, [diffChanged(note.body, body)], line);
	}

	#selectOut(p: NotePaneState, body: string, sel: Extract<BlockIntent, { kind: 'select' }>) {
		const block = this.#insertBase?.on === 'note' ? this.#insertBase.block : undefined;
		const b = block && blockBounds(body, block);
		const blank = !b || block.blank === true || !body.slice(b.from + b.prefix, b.to).trim();
		if (sel.to === 'note' || blank) {
			this.exitEditor(body);
			if (sel.to === 'note') void tick().then(() => selectNote(p));
			return;
		}
		const back = sel.to === 'up' || sel.to === 'left';
		const by = sel.to === 'up' || sel.to === 'down' ? 'line' : 'character';
		void this.#closeAndSelect(p, body, sel.anchor, sel.head).then(() =>
			document.getSelection()?.modify('extend', back ? 'backward' : 'forward', by)
		);
	}

	/** `at` is a source offset into `drawn`, the body that `p` draws, outside
	    its open block. False with no block open on `p`. */
	shiftPress(
		p: NotePaneState,
		drawn: string,
		at: number,
		editor: Pick<BlockEditorHandle, 'anchor'>
	): boolean {
		const s = this.#insertBase;
		const body = s?.on === 'note' && s.pane === p && s.block ? s.buffer?.() : undefined;
		if (body === undefined) return false;
		void this.#closeAndSelect(p, body, editor.anchor(), onto(drawn, body)(at));
		return true;
	}

	/** `anchor` and `head` are offsets into `body`, the editor's text, and the
	    commit can renumber or drop lines around the block. */
	#closeAndSelect(p: NotePaneState, body: string, anchor: number, head: number) {
		this.exitEditor(body);
		const at = onto(body, notes.byId(p.id)?.body ?? body);
		return selectSource(p, at(anchor), at(head));
	}

	removeSelection(sel: EditableSelection, insert: string) {
		const { body, from, to, pane } = sel;
		const removed = exactOrLog(sel) ? removeRange(body, from, to, insert, pane.closed) : null;
		this.selectionAct(
			sel,
			removed ?? {
				body: body.slice(0, from) + insert + body.slice(from),
				caret: from + insert.length
			}
		);
	}

	/** Opens an editor for Cmd+V over a selection of drawn text, and the
	    browser's paste then goes to that editor. Inside one block the editor
	    opens with the text selected, so its own rules for a paste over a
	    selection apply. */
	pasteOver(sel: EditableSelection) {
		const { body, from, to } = sel;
		if (sel.exact && this.blockOf(sel)) this.selectionAct(sel, { body, caret: to, anchor: from });
		else this.removeSelection(sel, '');
	}

	/** The stop that both ends of `sel` are in. */
	blockOf({ pane, body, from, to }: EditableSelection): CursorTarget | undefined {
		const [a, z] = [lineCol(body, from)[0], lineCol(body, to)[0]];
		return this.targetsOf(pane).find((t) => t.line <= a && z <= t.lend);
	}

	/**
	 * One write and one undo step that selects the text again. `edit.body` is
	 * computed on `sel.body`, the body that the pane drew, and a peer's text
	 * that the doc took since then stays.
	 */
	selectionAct(sel: EditableSelection, edit: SelectionEdit) {
		const p = sel.pane;
		this.focusPane(p);
		this.commitEditor();
		if (!notes.byId(p.id)) return;
		let next = edit.body;
		let caret = 'caret' in edit ? edit.caret : edit.select[0];
		const row = lineCol(next, caret)[0];
		// an empty paragraph isn't a block; its editor writes it, and leaving it empty writes nothing
		const empty =
			'caret' in edit &&
			!cursorTargets(parseBlocks(next), () => false).some((t) => t.line <= row && row <= t.lend);
		if (empty) [next, caret] = withoutLine(next, row);
		if (next !== sel.body) this.#actOn(p, sel, next, caret);
		if ('select' in edit) void selectSource(p, ...edit.select);
		else if (empty) this.appendBlock(p, caret);
		else this.#openAt(p, caret, edit.anchor);
	}

	#actOn(p: NotePaneState, sel: EditableSelection, next: string, caret: number) {
		const h = noteHistory(p.id);
		h?.step();
		const depth = h?.depth ?? 0;
		const was = h && onto(sel.body, h.text);
		const ends = h && was && { before: h.anchor(was(sel.from)), selEnd: h.anchor(was(sel.to), -1) };
		const tree = this.#treeFor(p.id);
		const top = tree.cur;
		const entries = this.#writeRenumbered(p, sel.body, next, lineCol(next, caret)[0]);
		this.#recordChange(p, entries, lineCol(sel.body, sel.from)[0]);
		this.lastChange = null;
		if (h && ends && h.depth > depth) h.mark({ ...ends, after: onto(next, h.text)(caret) });
		else if (!h && tree.cur !== top) {
			const node = tree.cur;
			[node.cursorBefore, node.colBefore] = lineCol(sel.body, sel.from);
			node.selEnd = lineCol(sel.body, sel.to);
			[node.cursorAfter, node.colAfter] = lineCol(next, caret);
		}
	}

	/** Writes the walk's tick as a checkbox click does, without its undo entry,
	    since the user didn't make it. Toggles, so the caller ticks only an open
	    box. */
	tickBox(id: string, line: number) {
		const note = notes.byId(id);
		if (!note) return;
		const body = toggleCheckbox(note.body, line);
		if (body !== note.body) this.#writeBody(id, body, true, { tracked: false });
	}

	editTagChip(pane: NotePaneState, i: number) {
		this.commitEditor();
		this.focusPane(pane);
		const note = notes.byId(pane.id);
		if (!note) return;
		const row = new TagRow(this, pane, true);
		this.openSurface(row);
		row.sel = i;
		row.openInput(i < note.tags.length ? 'i' : 'A');
	}

	closePaneOf(pane: PaneState) {
		this.focusPane(pane);
		this.closePane();
	}

	/**
	 * One event handler can end one pane's session and open another's in a
	 * single Svelte flush; the new input's `focus()` then blurs the old editor,
	 * whose handler would commit a note body into the query field that replaced
	 * it.
	 */
	exitEditorOf(pane: PaneState, text: string | null) {
		if (this.insertPane !== pane) return;
		this.exitEditor(text);
	}

	commitEditor() {
		const open = this.#insertBase;
		if (open) this.exitEditor(open.buffer?.() ?? null);
	}

	/**
	 * The whole visit is one undo unit, however many times Esc switched between
	 * insert and normal mode. `text === null` means the editor is gone, so the
	 * session is abandoned instead of committed.
	 */
	exitEditor(text: string | null) {
		// Esc unmounts the editor, which blurs it
		if (this.mode === 'reader') return;
		const base = this.#insertBase;
		this.#insertBase = null;
		this.formatMenu = null;
		this.mode = 'reader';
		// an unbound session's doc stays unwritable through the exit's write,
		// which goes to the save
		try {
			if (!base) return;
			if (base.on === 'query') return this.#exitQueryInsert(base.pane, text);
			this.#exitNoteInsert(base, text);
			noteHistory(base.pane.id)?.step();
		} finally {
			this.#stopStoring();
		}
	}

	/** Abandoning a query edit doesn't require a rollback, since the field wrote
	    nothing on entry. */
	#exitQueryInsert(pane: QueryPaneState, text: string | null) {
		if (text === null || !this.panes.includes(pane)) return;
		if (normalize(text) !== pane.q) this.#setQuery(pane, text);
	}

	#exitNoteInsert(base: Extract<InsertBase, { on: 'note' }>, body: string | null) {
		const p = base.pane;
		if (body === null || !this.panes.includes(p)) {
			// an unbound session's stored typing stays, as one undo step
			if (!base.bound && base.based !== base.body && notes.byId(p.id)) {
				this.#recordChange(p, [diffChanged(base.body, base.based)], base.line);
				void saves.drain();
			}
			// only a seeded, bound session wrote at entry. The live history undoes
			// the session's text alone. A deleted note's doc must not get any
			// more writes.
			if (!base.seed || !base.bound || !notes.byId(p.id)) return;
			const h = noteHistory(p.id);
			if (h) {
				h.discard();
				flushStore(p.id);
			} else this.#writeBody(p.id, base.body, false, { from: null });
			return;
		}
		// diff against `base.body`, not the store, which a bound session's typing
		// has reached already. The typed region comes from the editor's text
		// before any renumbering, and its end is the renumber `seam`.
		const r = base.repeat;
		const typed = r ? this.#typedRegion(r.spliced, body, r.start) : null;
		// a bound session's doc has its text, and an unbound one's save has `based`
		const held = base.bound ? body : undefined;
		let entries: UndoEntry[] = [];
		if (body === base.body && body === base.based) {
			// The store lags the doc on a timer and can have the undone text.
			flushStore(p.id);
		} else if (r && typed) {
			entries = this.#writeRenumbered(
				p,
				base.body,
				body,
				r.start + typed.length,
				held ?? base.based
			);
		} else {
			this.#writeBody(p.id, body, true, { base: held ?? base.based, from: held });
			if (body !== base.body) entries = [diffChanged(base.body, body)];
		}
		// the block may have grown or shrunk, or be the one `o`/`O` opened
		this.#landOnLine(p, base.land);
		this.#recordChange(p, entries, base.line, base.bound ? base : undefined, base.block?.apart);
		// set `.` even when nothing was typed; after `dd`, `i`, Esc, Esc, `.` must
		// not delete a second block
		this.#recordInsertRepeat(base, typed);
	}

	/**
	 * `lines` is the typed region read by position, not the session's diff; a
	 * diff drops what the typed text shares with what it replaced, so `c2c` over
	 * `x`/`y` retyped as `x`/`z` would repeat as a bare `z`.
	 */
	#recordInsertRepeat(base: Extract<InsertBase, { on: 'note' }>, lines: string[] | null) {
		if (!lines) {
			this.lastChange = null;
			return;
		}
		if (base.how === 'c' && base.motion)
			this.lastChange = { kind: 'change', motion: base.motion, count: base.count ?? null, lines };
		else if ((base.how === 'o' || base.how === 'O') && lines.length)
			this.lastChange = { kind: 'open', how: base.how, lines };
		else this.lastChange = null;
	}

	/** `spliced` is the body as `o`/`O`/`c` left it, and `newBody` is the body
	    at Esc. */
	#typedRegion(spliced: string, newBody: string, start: number): string[] | null {
		const pre = spliced.split('\n');
		const post = newBody.split('\n');
		const k = post.length - pre.length + 1;
		if (k < 0 || start >= pre.length) return null;
		for (let i = 0; i < start; i++) if (pre[i] !== post[i]) return null;
		for (let i = start + 1; i < pre.length; i++) if (pre[i] !== post[i + k - 1]) return null;
		return post.slice(start, start + k);
	}

	/** `d` and `p` re-enter their own commands, so each repeat records the same
	    change again and is its own undo unit. */
	repeatChange(count: number | null = null) {
		const c = this.lastChange;
		if (!c) return;
		switch (c.kind) {
			case 'delete':
				return this.operate('d', c.motion, count ?? c.count);
			case 'paste':
				return this.pasteLines(c.before, count ?? c.count);
			case 'shift':
				return this.operate(c.dir > 0 ? '>' : '<', c.motion, count ?? c.count);
			case 'todo':
				return this.toggleDoneAtCursor(count ?? c.count);
			case 'promote':
				return this.promoteAtCursor();
			case 'change':
				return this.#repeatChange({ ...c, count: count ?? c.count });
			case 'open':
				return this.#repeatOpen(c, count);
		}
	}

	#repeatChange(c: { motion: OpMotion; count: number | null; lines: string[] }) {
		const s = this.#spanOf(c.motion, c.count);
		if (!s) return;
		const { p, note, lines, inner, range } = s;
		this.register = trimBlankEdges(lines.slice(inner.start, inner.end + 1));
		const next = lines.slice();
		next.splice(inner.start, inner.end - inner.start + 1, ...c.lines);
		const body = next.join('\n');
		if (body === note.body) return this.#cursorAt(p, range.from);
		// the recorded lines are never renumbered, so `seam` starts after them
		const entries = this.#writeRenumbered(p, note.body, body, inner.start + c.lines.length);
		this.#cursorAt(p, range.from);
		this.#recordChange(p, entries, inner.start);
	}

	#repeatOpen(c: { how: OpenKind; lines: string[] }, count: number | null = null) {
		const s = this.#cursorNote();
		if (!s?.target) return;
		const { p, note, blocks, target } = s;
		const lines = note.body.split('\n');
		const at =
			c.how === 'O' ? target.line : Math.min(contentEnd(blocks, target), lines.length - 1) + 1;
		// `3.` after `o` opens the line three times, as `3o` would
		const opened = Array.from({ length: Math.max(1, count ?? 1) }, () => c.lines).flat();
		const body = lines.slice(0, at).concat(opened, lines.slice(at)).join('\n');
		// `seam` is `at`, so the reinserted markers renumber into the destination
		// list along with the tail
		const entries = this.#writeRenumbered(p, note.body, body, at);
		this.#landOnLine(p, at);
		this.#recordChange(p, entries, target.line);
	}
}

export const app = new App();

// The CRDT layer applies bodies through the app, not straight into the store,
// because folds are pane state and any body change moves their lines.
setBodyApplier((id, body, kind) => {
	app.applyDocBody(id, body, kind);
	app.followDoc(id);
});
setEarlyEdits({
	early: (id) => app.earlyEdits(id),
	land: (id) => app.earlyLand(id),
	dropTree: (id) => app.dropUndoTree(id)
});
