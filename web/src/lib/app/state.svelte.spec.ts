import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { ApiError } from '$lib/api/client';
import { rng } from '$lib/bench/corpus';
import { acquireDoc, writeTyping } from '$lib/notes/docs-chunk';
import { forgetMinted, isMinted } from '$lib/notes/minted';
import { saves } from '$lib/notes/saves';
import { shown } from '$lib/notes/snippet';
import { notes } from '$lib/notes/store.svelte';
import { TITLE_CHARS_NOTICE } from '$lib/notes/title';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';
import { swapped } from '$lib/notes/word-index-testing';
import { STEP_MS } from '$lib/stack/layout';

import { handleKeydown } from './keys';
import { notice } from './notice.svelte';
import { prefs } from './prefs.svelte';
import { HintMode } from './surfaces/hints.svelte';
import { app, type InsertSeed, type NotePaneState, type QueryPaneState } from './state.svelte';

// These tests use vim's keys, which default to off.
prefs.set('vim', 'on');

// Line numbers of NOTE. A pane's `closed` lists source lines:
//   0  intro para
//   2  - a        folds at 2
//   3    - a1     folds at 3
//   4      - a1x  leaf
//   5    - a2     leaf
//   6  - b        folds at 6
//   7    - b1     leaf
const NOTE: Note = {
	id: 'n1',
	title: 'toggle fixture',
	body: 'intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

// A body save waits for the doc's state until its test ends, so it never
// reaches a later test.
const waiting: ((err: Error) => void)[] = [];

beforeEach(() => {
	vi.spyOn(notes, 'state').mockImplementation(
		() => new Promise((_, reject) => waiting.push(reject))
	);
});

afterEach(async () => {
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
	for (const reject of waiting.splice(0)) reject(new Error('the test is over'));
	await saves.drain();
	notice.flash('');
	notice.text = null;
});

const stored = () => Object.values(storedSaves()).map((s) => s.body);

const pane = () => app.panes[0] as NotePaneState;
const cursorLine = () => app.targetsOf(pane())[pane().cur]?.line;

describe('toggleTreeAtCursor (⇧␣)', () => {
	beforeEach(() => {
		notes.all = [NOTE];
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [2, 3, 6] }];
		app.focus = 0;
	});

	it('opens the whole subtree when any fold in it is closed', () => {
		pane().cur = 1;
		app.toggleTreeAtCursor();
		expect(pane().closed).toEqual([6]);
		expect(cursorLine()).toBe(2);
	});

	it('closes the whole subtree when it is fully open', () => {
		pane().closed = [6];
		pane().cur = 1;
		app.toggleTreeAtCursor();
		expect([...pane().closed].sort((a, b) => a - b)).toEqual([2, 3, 6]);
		expect(cursorLine()).toBe(2);
	});

	it('treats a partially open subtree as closed and opens the rest', () => {
		pane().closed = [3, 6];
		pane().cur = 1;
		app.toggleTreeAtCursor();
		expect(pane().closed).toEqual([6]);
	});

	it('unfolds from a leaf via the nearest foldable ancestor, keeping the cursor on the leaf', () => {
		pane().closed = [3, 6];
		pane().cur = 3;
		app.toggleTreeAtCursor();
		expect(pane().closed).toEqual([6]);
		expect(cursorLine()).toBe(5);
	});

	it('folding from inside the subtree lands the cursor on the fold root, never a hidden line', () => {
		pane().closed = [6];
		pane().cur = 3;
		app.toggleTreeAtCursor();
		expect(pane().closed).toEqual([6, 3]);
		expect(cursorLine()).toBe(3);
	});

	it('is a no-op on a paragraph outside any fold', () => {
		pane().cur = 0;
		app.toggleTreeAtCursor();
		expect(pane().closed).toEqual([2, 3, 6]);
		expect(cursorLine()).toBe(0);
	});
});

// updated_at makes the blank query's order deterministic (match sorts newest first)
const NOTE2: Note = {
	id: 'n2',
	title: 'second fixture',
	body: 'another note',
	tags: [],
	created_at: '2026-01-02T00:00:00Z',
	updated_at: '2026-01-02T00:00:00Z'
};

/** `handleKeydown` requires an element target. */
function press(key: string, init: KeyboardEventInit = {}) {
	const el = document.createElement('div');
	el.addEventListener('keydown', handleKeydown);
	const e = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
	el.dispatchEvent(e);
	return e;
}

/** The test browser's window is one pane wide; `body` runs at width `w`. */
async function atWidth(w: number, body: () => unknown) {
	const was = app.viewport;
	app.setViewport(w, 900);
	try {
		await body();
	} finally {
		app.setViewport(was.w, was.h);
	}
}

/** Resets every mode and surface that takes keys ahead of the stack keys.
    Not through `exitInsert(null)`, which rolls the body back and would
    restore the previous test's note over this one's fixture. */
function resetStackMode() {
	app.mode = 'reader';
	app.overlay = null;
	app.surface = null;
	app.grammar.clear();
	app.register = null;
	app.lastChange = null;
}

const caretAt = () => app.insert?.caret;
const seedOf = () => {
	const s = app.insert;
	return s?.on === 'note' ? s.seed : undefined;
};

// A query pane's buffer is [query field, ...result rows]: `cur` 0 is the field,
// and a hit at row `ri` is stop `ri + 1`. With the blank (everything) query the
// hits are n2 (newer) then n1, so stop 1 = n2 and stop 2 = n1.
describe('l / Enter in a query pane', () => {
	const qp = () => app.panes[0] as QueryPaneState;

	beforeEach(() => {
		notes.all = [NOTE, NOTE2];
		resetStackMode();
		app.panes = [{ type: 'query', q: '', cur: 1 }];
		app.focus = 0;
	});
	afterEach(() => vi.restoreAllMocks());

	it('l opens the focused hit when the query pane is the rightmost pane', () => {
		press('l');
		expect(app.panes.length).toBe(2);
		expect(app.panes[1]).toMatchObject({ type: 'note', id: 'n2' });
		expect(app.focus).toBe(1);
	});

	it('l navigates right, not opening a new pane, when one is already open there', () => {
		app.panes.push({ type: 'note', id: 'n1', cur: 0, closed: [] });
		press('l');
		expect(app.panes.length).toBe(2);
		expect(app.focus).toBe(1);
	});

	it('Enter still opens the focused hit even with a pane to the right', () => {
		app.panes.push({ type: 'note', id: 'n1', cur: 0, closed: [] });
		press('Enter');
		expect(app.panes.length).toBe(3);
		expect(app.panes[1]).toMatchObject({ type: 'note', id: 'n2' });
		expect(app.focus).toBe(1);
	});

	it('a query pane is a treeless buffer: w/% are j and b is k there', () => {
		press('w');
		expect(qp().cur).toBe(2);
		press('b');
		expect(qp().cur).toBe(1);
		press('%');
		expect(qp().cur).toBe(2);
		press('%');
		expect(qp().cur).toBe(2);
		press('k');
		press('G');
		expect(qp().cur).toBe(2);
	});

	it('an editing operator never arms over a query pane — there is nothing there to edit', () => {
		press('d');
		expect(app.grammar.state.at).toBe('idle');
		press('j');
		expect(qp().cur).toBe(2);
	});

	it('yy copies the cursor hit title: clipboard and register both', async () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
		press('y');
		expect(app.grammar.state).toMatchObject({ at: 'operator', op: 'y' });
		press('y');
		expect(app.grammar.state.at).toBe('idle');
		expect(write).toHaveBeenCalledWith('second fixture');
		expect(app.register).toEqual(['second fixture']);
	});

	it('a count takes that many rows, clamped to the end of the list (vim 3yy)', () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
		press('3');
		press('y');
		press('y');
		expect(write).toHaveBeenCalledWith('second fixture\ntoggle fixture');
		expect(app.register).toEqual(['second fixture', 'toggle fixture']);
	});

	it('an armed y aborts on any key but its double, swallowing it (vim discard)', () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
		press('y');
		press('q');
		expect(app.panes.length).toBe(1);
		expect(app.grammar.state.at).toBe('idle');
		expect(write).not.toHaveBeenCalled();
		expect(app.register).toBeNull();
	});

	it('y never arms on the query field — a no-op yy must not swallow a key', () => {
		qp().cur = 0;
		press('y');
		expect(app.grammar.state.at).toBe('idle');
		press('j');
		expect(qp().cur).toBe(1);
		expect(app.register).toBeNull();
	});

	it('k off the first row reaches the query field, and j comes back', () => {
		press('k');
		expect(qp().cur).toBe(0);
		press('k');
		expect(qp().cur).toBe(0);
		press('j');
		expect(qp().cur).toBe(1);
	});

	it('gg lands on the query field and G on the last hit — it is one buffer', () => {
		press('G');
		expect(qp().cur).toBe(2);
		press('g');
		press('g');
		expect(qp().cur).toBe(0);
	});

	it('the field is a stop even with no results, so k always reaches it', () => {
		notes.all = [];
		qp().cur = 1;
		press('k');
		expect(qp().cur).toBe(0);
		expect(app.queryCur(qp())).toBe(0);
	});

	it('Enter on the query field edits it, rather than opening anything', () => {
		qp().cur = 0;
		press('Enter');
		expect(app.mode).toBe('insert');
		expect(app.panes.length).toBe(1);
		expect(caretAt()).toBe(0);
	});

	it('i and A open the field, at its start and its end; o/O have no line to open', () => {
		qp().q = 'botc';
		qp().cur = 0;
		press('i');
		expect(app.mode).toBe('insert');
		expect(caretAt()).toBe(0);

		app.exitEditor(null);
		press('A');
		expect(caretAt()).toBe(4);

		app.exitEditor(null);
		press('o');
		expect(app.mode).toBe('reader');
		press('O');
		expect(app.mode).toBe('reader');
	});

	it('a query session holds its pane and its caret, and nothing a note entry armed', () => {
		app.panes.push({ type: 'note', id: 'n1', cur: 0, closed: [] });
		const q = app.panes[0] as QueryPaneState;
		app.setFocus(1);
		app.enterInsert('o');
		app.exitEditor(null);
		expect(app.insert).toBeNull();

		app.editQuery(q);

		expect(app.insert).toEqual({ on: 'query', pane: q, caret: 0 });
	});

	it('i on a result row does nothing: a search result is not editable', () => {
		qp().cur = 1;
		press('i');
		expect(app.mode).toBe('reader');
	});

	it('Esc commits the field, re-running the query and re-clamping the cursor', async () => {
		await swapped(notes);
		qp().cur = 0;
		press('i');
		app.exitEditor('  second  ');
		expect(app.mode).toBe('reader');
		expect(qp().q).toBe('second');
		expect(app.hitsOf(qp()).map((h) => h.id)).toEqual(['n2']);
	});

	it('an abandoned field session leaves the query alone — it wrote nothing on the way in', () => {
		qp().q = 'tag:-';
		qp().cur = 0;
		press('i');
		app.exitEditor(null);
		expect(app.mode).toBe('reader');
		expect(qp().q).toBe('tag:-');
	});

	// A button activated from the keyboard doesn't send a mousedown, so nothing
	// has focused its pane first.
	it('editQuery acts on its own pane, even when another pane has focus', () => {
		app.panes.push({ type: 'note', id: 'n1', cur: 0, closed: [] });
		app.focus = 1;
		const q = app.panes[0] as QueryPaneState;

		app.editQuery(q);

		expect(app.focus).toBe(0);
		expect(app.mode).toBe('insert');
		expect(caretAt()).toBe(0);
		expect(notes.byId('n1')!.body).toBe(NOTE.body);
	});

	// Each pane only mounts its input when the session's pane is that pane object, and Svelte
	// deep-proxies what a `$state` field stores.
	it('insertPane is the very pane object the session belongs to, not a copy of it', () => {
		app.panes.push({ type: 'note', id: 'n1', cur: 0, closed: [] });
		const q = app.panes[0] as QueryPaneState;
		const n = app.panes[1];

		app.editQuery(q);
		expect(app.insertPane).toBe(q);
		app.exitEditor(null);
		expect(app.insertPane).toBeNull();

		app.setFocus(1);
		app.enterInsert('i');
		expect(app.insertPane).toBe(n);
		app.exitEditor(null);
		expect(app.insertPane).toBeNull();
	});

	// A click with no mousedown before it ends a note's session and opens the
	// query's in one handler, with no Svelte flush between. The textarea's blur
	// then arrives late, with the note's whole body.
	it('a blurring editor cannot commit its text into the session that replaced it', () => {
		app.panes.push({ type: 'note', id: 'n1', cur: 0, closed: [] });
		const q = app.panes[0] as QueryPaneState;
		const n = app.panes[1]!;

		app.setFocus(1);
		app.enterInsert('i');
		expect(app.insertPane).toBe(n);

		app.editQuery(q);
		expect(app.insertPane).toBe(q);

		app.exitEditorOf(n, 'intro para\n\n- a\n  - a1');

		expect(app.insertPane).toBe(q);
		expect(q.q).toBe('');
	});

	it('openHit acts on its own pane too: the note opens right of the QUERY pane', () => {
		app.panes.push({ type: 'note', id: 'n1', cur: 0, closed: [] });
		app.focus = 1;
		const q = app.panes[0] as QueryPaneState;

		app.openHit(q, 'n2');

		expect(app.panes[1]).toMatchObject({ type: 'note', id: 'n2' });
		expect(q.cur).toBe(1);
	});

	it('a parked cursor cannot outlive the hits it pointed at', () => {
		qp().cur = 2;
		notes.all = [NOTE2];
		expect(app.queryCur(qp())).toBe(1);
		press('Enter');
		expect(app.panes[1]).toMatchObject({ type: 'note', id: 'n2' });
	});
});

describe('H / L move the focused pane along the stack', () => {
	const ids = () => app.panes.map((p) => (p.type === 'note' ? p.id : p.q));
	const open = (...names: string[]) => {
		app.panes = names.map((q) => ({ type: 'query', q, cur: 0 }));
	};
	const quiet = () => new Promise((r) => setTimeout(r, STEP_MS + 20));

	const forget = () => {
		localStorage.removeItem('ashtwin-view');
		sessionStorage.removeItem('ashtwin-view');
	};

	beforeEach(async () => {
		forget();
		notes.all = [NOTE, NOTE2];
		resetStackMode();
		app.carried = null;
		open('A', 'B', 'C', 'D');
		app.focus = 0;
		app.ws = 0;
		await quiet();
	});
	afterEach(forget);

	it('L on A, with A and B open, leaves B A and the focus on A', () => {
		open('A', 'B');
		const a = app.panes[0];
		press('L');
		expect(ids()).toEqual(['B', 'A']);
		expect(app.focus).toBe(1);
		expect(app.focused()).toBe(a);
		expect(app.carried).toBe(a);
	});

	it('H moves it left, and the focus goes with it', () => {
		app.setFocus(2);
		press('H');
		expect(ids()).toEqual(['A', 'C', 'B', 'D']);
		expect(app.focus).toBe(1);
		expect(ids()[app.focus]).toBe('C');
	});

	it('a count moves it that many places', () => {
		press('2');
		press('L');
		expect(ids()).toEqual(['B', 'C', 'A', 'D']);
		expect(app.focus).toBe(2);
		press('2');
		press('H');
		expect(ids()).toEqual(['A', 'B', 'C', 'D']);
		expect(app.focus).toBe(0);
	});

	it('a count past the end stops at the end', () => {
		press('9');
		press('L');
		expect(ids()).toEqual(['B', 'C', 'D', 'A']);
		expect(app.focus).toBe(3);
		press('9');
		press('H');
		expect(ids()).toEqual(['A', 'B', 'C', 'D']);
		expect(app.focus).toBe(0);
	});

	it('at the end it does nothing and never wraps', () => {
		const panes = app.panes;
		press('H');
		expect(app.panes).toBe(panes);
		expect(ids()).toEqual(['A', 'B', 'C', 'D']);
		expect(app.focus).toBe(0);
		app.setFocus(3);
		press('L');
		expect(ids()).toEqual(['A', 'B', 'C', 'D']);
		expect(app.focus).toBe(3);
		expect(app.carried).toBe(null);
		expect(app.scrub).toBe(false);
	});

	it("moves neither pane's cursor", () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 3, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		press('L');
		expect(app.panes.map((p) => [p.type === 'note' && p.id, p.cur])).toEqual([
			['n2', 0],
			['n1', 3]
		]);
		expect(app.cursorStop()).toBe(3);
	});

	it('an operator before H or L cancels, editing and moving nothing', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 1, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		for (const keys of ['dL', 'yL', 'dH', '2d3L']) {
			for (const k of keys) press(k);
			expect(app.grammar.state.at, keys).toBe('idle');
			expect(app.panes.map((p) => p.type === 'note' && p.id)).toEqual(['n1', 'n2']);
			expect(notes.byId('n1')!.body).toBe(NOTE.body);
		}
		press('j');
		expect(app.cursorStop()).toBe(2);
		expect(app.register).toBe(null);
	});

	it('the window follows the moved pane, as a key step does', async () => {
		await atWidth(1440, () => {
			expect(app.layout.k).toBe(2);
			press('L');
			expect(ids()).toEqual(['B', 'A', 'C', 'D']);
			expect(app.ws).toBe(0);
			press('L');
			expect(ids()).toEqual(['B', 'C', 'A', 'D']);
			expect(app.ws).toBe(1);
			press('2');
			press('H');
			expect(ids()).toEqual(['A', 'B', 'C', 'D']);
			expect(app.ws).toBe(0);
			expect(app.layout.ws).toBe(0);
		});
	});

	it('is a step: a second move inside one transition snaps, as held h/l does', async () => {
		await atWidth(1440, async () => {
			const a = app.panes[0];
			press('L');
			expect(app.ws).toBe(0);
			expect(app.scrub).toBe(false);
			press('L');
			expect(app.scrub).toBe(true);
			expect(app.carried).toBe(a);
			await quiet();
			expect(app.scrub).toBe(false);
			expect(app.carried).toBe(null);
		});
	});

	it('the new order is saved, and a reload opens it with the focus on the moved pane', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 2, closed: [2] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] },
			{ type: 'query', q: 'tag:x', cur: 0 }
		];
		press('2');
		press('L');
		app.saveView();
		// a reload of this tab restores its own view, ahead of the shared one
		const saved = JSON.parse(sessionStorage.getItem('ashtwin-view')!) as {
			panes: { id?: string; q?: string }[];
			focus: number;
		};
		expect(saved.panes.map((p) => p.id ?? p.q)).toEqual(['n2', 'tag:x', 'n1']);
		expect(saved.focus).toBe(2);
		localStorage.removeItem('ashtwin-view');
		app.init();
		expect(ids()).toEqual(['n2', 'tag:x', 'n1']);
		expect(app.focus).toBe(2);
		expect(app.panes[2]).toEqual({ type: 'note', id: 'n1', cur: 2, closed: [2] });
	});
});

// READER's cursor is on a whole block, so `I` is `i` and `a` is `A`.
describe('I / a insert aliases', () => {
	beforeEach(() => {
		notes.all = [NOTE];
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [] }];
		app.focus = 0;
	});

	it('I opens the session i does', () => {
		press('i');
		const at = caretAt();
		app.exitEditor(null);
		press('I');
		expect(app.mode).toBe('insert');
		expect(caretAt()).toBe(at);
	});

	it('a opens the session A does', () => {
		press('A');
		const at = caretAt();
		app.exitEditor(null);
		press('a');
		expect(app.mode).toBe('insert');
		expect(caretAt()).toBe(at);
	});
});

describe('init / the everything-query', () => {
	beforeEach(() => {
		localStorage.removeItem('ashtwin-view');
		sessionStorage.removeItem('ashtwin-view');
		notes.all = [NOTE, NOTE2];
		resetStackMode();
		app.panes = [];
		app.focus = 0;
	});

	it('opens one query pane on everything, newest first, cursor on the first hit', () => {
		app.init();
		expect(app.panes.length).toBe(1);
		expect(app.panes[0]).toMatchObject({ type: 'query', q: '', cur: 1 });
		expect(app.hitsOf(app.panes[0] as QueryPaneState).map((h) => h.id)).toEqual(['n2', 'n1']);
		expect(app.focus).toBe(0);
	});

	it('with no notes at all the cursor rests on the query field', () => {
		notes.all = [];
		app.init();
		expect(app.panes[0]).toMatchObject({ cur: 0 });
	});

	it('a blank query names itself on a collapsed spine, where a blank label is useless', () => {
		app.init();
		expect(app.labelOf(app.panes[0]!)).toBe('all');
	});
});

describe('a locally matched row', () => {
	const at = (i: number, body: string): Note => ({
		id: `s${i}`,
		title: `snippet ${i}`,
		body,
		tags: ['shape'],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: `2026-01-01T00:00:${String(59 - i).padStart(2, '0')}Z`
	});
	const x = (n: number) => 'x'.repeat(n);
	const shapes: [string, string][] = [
		['', ''],
		['short', 'short'],
		['a\n\nb\nc', 'a b c'],
		[x(80), x(80)],
		[x(81), x(80) + '…'],
		[x(79) + '\n\n\ny', x(79) + ' …'],
		[x(79) + '\n\n\n', x(79)],
		['\n'.repeat(500) + 'z'.repeat(100), 'z'.repeat(80) + '…'],
		['ab\n'.repeat(100), 'ab ab '.repeat(13) + 'ab' + '…'],
		['\n'.repeat(1000), ''],
		[x(79) + '😀y', x(79) + '\ud83d…'],
		[x(40) + '\n'.repeat(60) + x(40) + '\n' + x(5), x(40) + ' ' + x(39) + '…']
	];

	beforeEach(() => {
		notes.all = shapes.map(([body], i) => at(i, body));
		resetStackMode();
		app.panes = [];
		app.focus = 0;
	});

	it.each(['', 'tag:shape'])(
		'shows the start of the body, its newline runs as spaces, for %j',
		(q) => {
			app.openQuery(q);
			const hits = app.hitsOf(app.panes[0] as QueryPaneState);
			expect(hits.map((h) => [h.id, h.title])).toEqual(
				shapes.map((_, i) => [`s${i}`, `snippet ${i}`])
			);
			expect(hits.map((h) => h.snippet)).toEqual(shapes.map(([, snippet]) => snippet));
		}
	);

	it('cuts at 80 characters of what the reader shows, whatever the body holds', () => {
		const rand = rng(0x5e1f);
		const pick = ['a', 'b', ' ', '\n', '\n', '\n'];
		const bodies = Array.from({ length: 300 }, () =>
			Array.from({ length: Math.floor(rand() * 400) }, () => pick[Math.floor(rand() * 6)]).join('')
		);
		notes.all = bodies.map((body, i) => ({ ...at(0, body), id: `r${i}` }));
		app.openQuery('');
		const snippets = new Map(
			app.hitsOf(app.panes[0] as QueryPaneState).map((h) => [h.id, h.snippet])
		);
		bodies.forEach((body, i) => {
			const flat = shown(body).replace(/\n+/g, ' ');
			expect(snippets.get(`r${i}`)).toBe(flat.length > 80 ? flat.slice(0, 80) + '…' : flat);
		});
	});
});

describe('free-text queries', () => {
	const only = () => app.panes[0] as QueryPaneState;
	const ids = () => app.hitsOf(only()).map((h) => h.id);
	const retype = (q: string) => {
		only().cur = 0;
		app.enterInsert('A');
		app.exitEditor(q);
	};

	beforeEach(async () => {
		notes.all = [NOTE, NOTE2];
		await swapped(notes);
		resetStackMode();
		app.panes = [];
		app.focus = 0;
	});

	it('finds a note by two words in either order, and lands on its row', () => {
		// `fixture` is in both titles, and `another` is in one body
		for (const q of ['fixture another', 'another fixture']) {
			app.panes = [];
			app.openQuery(q);
			expect(ids()).toEqual(['n2']);
			expect(only().cur).toBe(1);
		}
	});

	it('finds a note by letters from inside a title word, and not from inside a body word', () => {
		app.openQuery('oggl');
		expect(ids()).toEqual(['n1']);
		retype('anoth');
		expect(ids()).toEqual([]);
		expect(app.queryCur(only())).toBe(0);
	});

	it('stays on the field when the query runs again from it', () => {
		app.openQuery('fixture');
		expect(only().cur).toBe(1);
		retype('toggle');
		expect(ids()).toEqual(['n1']);
		expect(only().cur).toBe(0);
	});

	it('gives a note the same row until the note or the text changes', () => {
		app.openQuery('fixture');
		const row = (id: string) => app.hitsOf(only()).find((h) => h.id === id);
		const [one, two] = [row('n1'), row('n2')];
		expect(row('n1')).toBe(one);
		notes.patchLocal('n1', 'intro para, edited', 'copy');
		expect(row('n2')).toBe(two);
		expect(row('n1')).not.toBe(one);
		expect(row('n1')!.snippet).toBe('intro para, edited');
		retype('tag:x fixture');
		retype('fixture');
		expect(row('n2')).toBe(two);
		retype('fixture another');
		expect(row('n2')).not.toBe(two);
	});
});

describe('tag conjunction', () => {
	const tagged = (id: string, tags: string[], body: string, day: string): Note => ({
		id,
		title: `${id} fixture`,
		body,
		tags,
		created_at: `2026-01-${day}T00:00:00Z`,
		updated_at: `2026-01-${day}T00:00:00Z`
	});
	const Q1 = tagged('q1', ['botc'], 'piranesi', '01');
	const Q2 = tagged('q2', ['reading'], 'piranesi too', '02');
	const Q3 = tagged('q3', ['botc', 'reading'], 'piranesi as well', '03');
	const qp = () => app.panes[0] as QueryPaneState;
	const ids = () => app.hitsOf(qp()).map((h) => h.id);

	beforeEach(async () => {
		notes.all = [Q1, Q2, Q3];
		await swapped(notes);
		resetStackMode();
		app.panes = [];
		app.focus = 0;
	});

	it('answers a tag-only conjunction', () => {
		app.openQuery('tag:botc tag:reading');
		expect(ids()).toEqual(['q3']);
	});

	it('narrows the hits of the tail to the run, in their order', () => {
		app.openQuery('piranesi');
		const all = ids();
		expect([...all].sort()).toEqual(['q1', 'q2', 'q3']);
		app.openQuery('tag:botc piranesi');
		expect(app.focus).toBe(1);
		expect(app.hitsOf(app.panes[1] as QueryPaneState).map((h) => h.id)).toEqual(
			all.filter((id) => id !== 'q2')
		);
	});

	it('follows the corpus, so untagging a note drops it', async () => {
		app.openQuery('tag:botc piranesi');
		expect([...ids()].sort()).toEqual(['q1', 'q3']);
		notes.all = [{ ...Q1, tags: [] }, Q2, Q3];
		await swapped(notes);
		expect(ids()).toEqual(['q3']);
	});

	it('centers the snippet on the tail, not on the whole query', async () => {
		const long = 'a'.repeat(40) + ' piranesi ' + 'b'.repeat(60);
		notes.all = [{ ...Q1, body: long }];
		await swapped(notes);
		app.openQuery('tag:botc piranesi');
		expect(app.hitsOf(qp())[0]?.snippet).toBe('…' + long.slice(21, 101) + '…');
		app.panes = [];
		app.openQuery('tag:botc');
		expect(app.hitsOf(qp())[0]?.snippet).toBe(long.slice(0, 80) + '…');
	});

	it('focuses a pane already on the query, as a link does an open note', () => {
		app.openQuery('tag:botc');
		app.openQuery('tag:reading');
		expect(app.panes).toHaveLength(2);
		app.openQuery(' tag:botc\t');
		expect(app.panes).toHaveLength(2);
		expect(app.focus).toBe(0);
		expect(qp().q).toBe('tag:botc');
	});

	it('keeps the cursor of a free-text pane that it focuses again', () => {
		app.openQuery('piranesi');
		qp().cur = 2;
		app.openQuery('tag:botc');
		app.openQuery('piranesi');
		expect(app.panes).toHaveLength(2);
		expect(app.focus).toBe(0);
		expect(qp().cur).toBe(2);
	});

	it('normalizes the query it stores', () => {
		app.openQuery('\t tag:botc \n');
		expect(qp().q).toBe('tag:botc');
	});
});

// With `closed: [6]` the stops are
//   0 intro (line 0, depth 0)   3 a1x (line 4, depth 2)
//   1 a     (line 2, depth 0)   4 a2  (line 5, depth 1)
//   2 a1    (line 3, depth 1)   5 b   (line 6, depth 0)
describe('operators and motions', () => {
	const body = () => notes.byId('n1')!.body;

	beforeEach(() => {
		notes.all = [NOTE];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [6] }];
		app.focus = 0;
	});

	it('w skips a subtree, b climbs out of one, % pairs a root with its end', () => {
		press('w');
		expect(pane().cur).toBe(1);
		press('w');
		expect(cursorLine()).toBe(6);
		press('b');
		expect(cursorLine()).toBe(2);
		press('%');
		expect(cursorLine()).toBe(5);
		press('%');
		expect(cursorLine()).toBe(2);
		press('e');
		expect(cursorLine()).toBe(5);
	});

	it('a count multiplies across the operator: 2d1d deletes two stops', () => {
		pane().closed = [2, 3, 6];
		press('2');
		press('d');
		expect(app.grammar.state).toEqual({ at: 'operator', op: 'd', count: 2, digits: '' });
		press('1');
		press('d');
		expect(body()).toBe('- b\n  - b1');
		expect(app.grammar.state.at).toBe('idle');
	});

	it('dw on a parent takes its whole subtree, and P puts it back verbatim', () => {
		pane().cur = 1;
		press('d');
		press('w');
		expect(body()).toBe('intro para\n\n- b\n  - b1');
		expect(app.register).toEqual(['- a', '  - a1', '    - a1x', '  - a2']);
		expect(cursorLine()).toBe(2);
		press('P');
		expect(body()).toBe(NOTE.body);
	});

	it('dd on the last block, then P, fills the hole below the cursor', () => {
		pane().cur = 5;
		press('d');
		press('d');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2');
		expect(cursorLine()).toBe(5);
		press('P');
		expect(body()).toBe(NOTE.body);
		expect(cursorLine()).toBe(6);
	});

	it('dw on a last parent, then P, puts its subtree back at the end', () => {
		pane().closed = [];
		pane().cur = 5;
		press('d');
		press('w');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2');
		press('P');
		expect(body()).toBe(NOTE.body);
	});

	it('dd on a last paragraph, then P, restores its separator with it', () => {
		notes.all = [{ ...NOTE, body: 'one\n\ntwo\n\nthree' }];
		pane().closed = [];
		pane().cur = 2;
		press('d');
		press('d');
		expect(body()).toBe('one\n\ntwo');
		press('P');
		expect(body()).toBe('one\n\ntwo\n\nthree');
	});

	it('dd on a last paragraph, then P, keeps the final newline', () => {
		notes.all = [{ ...NOTE, body: 'x\n\ny\n' }];
		pane().closed = [];
		pane().cur = 1;
		press('d');
		press('d');
		expect(body()).toBe('x\n');
		press('P');
		expect(body()).toBe('x\n\ny\n');
	});

	it.each([
		['a list after a list', '- a\n\n- b', 1],
		['an ordered list after an ordered list', '1. a\n2. b\n\n1. x\n', 2]
	])('dd then P on %s keeps the blank between them', (_name, original, cur) => {
		notes.all = [{ ...NOTE, body: original }];
		pane().closed = [];
		pane().cur = cur;
		press('d');
		press('d');
		press('P');
		expect(body()).toBe(original);
	});

	it('P before a list that ends the note joins that list', () => {
		notes.all = [{ ...NOTE, body: 'x\n\n- a\n' }];
		pane().closed = [];
		pane().cur = 1;
		app.register = ['- z'];
		press('P');
		expect(body()).toBe('x\n\n- z\n- a\n');
	});

	it('the hole outlives a cursor trip away and back', () => {
		pane().cur = 5;
		press('d');
		press('d');
		press('k');
		press('P');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n- b\n  - b1\n    - a1x\n  - a2');
		press('u');
		expect(cursorLine()).toBe(4);
		press('j');
		press('P');
		expect(body()).toBe(NOTE.body);
	});

	it('the hole dies with the paste that fills it, and with undo', () => {
		pane().cur = 5;
		press('d');
		press('d');
		press('P');
		expect(body()).toBe(NOTE.body);
		press('k');
		press('P');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n- b\n  - b1\n  - a2\n- b\n  - b1');
		press('u');
		press('u');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2');
		press('u');
		expect(body()).toBe(NOTE.body);
		press('k');
		press('P');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n- b\n  - b1\n  - a2\n- b\n  - b1');
	});

	it('the hole dies with the register', () => {
		pane().cur = 5;
		press('d');
		press('d');
		press('y');
		press('y');
		press('P');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n  - a2');
		expect(cursorLine()).toBe(5);
	});

	it('the hole is where the cut began, so a fold opening on its block moves nothing', () => {
		pane().closed = [2, 3, 6];
		pane().cur = 2;
		press('d');
		press('d');
		expect(cursorLine()).toBe(2);
		pane().closed = [3];
		press('P');
		expect(body()).toBe(NOTE.body);
	});

	it('undoing the fill leaves the note as the cut left it, so the hole is back', () => {
		pane().cur = 5;
		press('d');
		press('d');
		press('P');
		press('u');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2');
		press('P');
		expect(body()).toBe(NOTE.body);
	});

	it('the hole is a source line, so a fold opening under it moves nothing', () => {
		pane().closed = [3, 6];
		pane().cur = 4;
		press('d');
		press('d');
		expect(cursorLine()).toBe(5);
		pane().closed = [];
		expect(cursorLine()).toBe(4);
		press('P');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n- b\n  - b1\n    - a1x\n  - a2');
	});

	it('d% deletes a subtree from its root; dgg sweeps up to the top', () => {
		pane().cur = 2;
		press('d');
		press('%');
		expect(body()).toBe('intro para\n\n- a\n  - a2\n- b\n  - b1');
		expect(cursorLine()).toBe(3);
		press('d');
		press('g');
		press('g');
		expect(body()).toBe('- b\n  - b1');
	});

	it('yy leaves the body alone and fills the register; y% yanks a subtree', () => {
		pane().cur = 1;
		press('y');
		press('y');
		expect(body()).toBe(NOTE.body);
		expect(app.register).toEqual(['- a']);
		press('y');
		press('%');
		expect(body()).toBe(NOTE.body);
		expect(app.register).toEqual(['- a', '  - a1', '    - a1x', '  - a2']);
		expect(pane().cur).toBe(1);
	});

	it('p on an unfolded parent pastes below its whole subtree, P above the parent', () => {
		notes.all = [{ ...NOTE, body: '- a\n  - a1\n  - a2\n- b' }];
		pane().closed = [];
		pane().cur = 3;
		press('y');
		press('y');
		pane().cur = 0;
		press('p');
		expect(body()).toBe('- a\n  - a1\n  - a2\n- b\n- b');
		press('u');
		pane().cur = 0;
		press('P');
		expect(body()).toBe('- b\n- a\n  - a1\n  - a2\n- b');
	});

	// `o`/`O`/`c` write nothing themselves; the editor applies the seed as the
	// session's first change.
	const applySeed = (s: InsertSeed) =>
		s.doc.slice(0, s.edit.from) + s.edit.insert + s.doc.slice(s.edit.to);

	it('cc arms the clear as the seed, keeps its marker, and opens insert mode', () => {
		pane().cur = 2;
		press('c');
		press('c');
		expect(body()).toBe(NOTE.body);
		expect(applySeed(seedOf()!)).toBe('intro para\n\n- a\n  - \n    - a1x\n  - a2\n- b\n  - b1');
		expect(app.register).toEqual(['  - a1']);
		expect(app.mode).toBe('insert');
		expect(caretAt()).toBe(20);
	});

	it('cc on a paragraph keeps the blank line that separates it from the next block', () => {
		pane().cur = 0;
		press('c');
		press('c');
		expect(applySeed(seedOf()!)).toBe('\n\n- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		expect(caretAt()).toBe(0);
	});

	it('cc seeds the editor with the pre-clear body and the edit that empties the block', () => {
		pane().cur = 2;
		press('c');
		press('c');
		expect(seedOf()!.doc).toBe(NOTE.body);
		expect(seedOf()!.edit.insert).toBe('  - ');
	});

	it('o seeds the editor with the pre-open body and the line it splices in', () => {
		pane().cur = 1;
		app.enterInsert('o');
		expect(seedOf()!.doc).toBe(NOTE.body);
		expect(seedOf()!.edit.insert).toBe('\n- ');
	});

	it('i splices nothing, so no seed a prior entry armed reaches its session', () => {
		press('o');
		app.exitEditor(null);
		press('i');
		expect(seedOf()).toBeUndefined();
	});

	it('a motion that cannot move aborts its operator: dj on the last stop', () => {
		pane().cur = 5;
		press('d');
		press('j');
		expect(body()).toBe(NOTE.body);
		press('d');
		press('k');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x');
	});

	it('an invalid key discards the whole pending sequence rather than running', () => {
		press('d');
		press('d');
		expect(body()).toBe('- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		press('d');
		press('u');
		expect(body()).toBe('- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		expect(app.grammar.state.at).toBe('idle');
		press('u');
		expect(body()).toBe(NOTE.body);
	});

	it('⌘Z and ⌘⇧Z undo and redo, and an armed operator dies with them', () => {
		press('d');
		press('d');
		press('d');
		press('z', { metaKey: true });
		expect(body()).toBe(NOTE.body);
		expect(app.grammar.state.at).toBe('idle');
		press('Z', { metaKey: true, shiftKey: true });
		expect(body()).toBe('- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
	});

	it('past the g prefix only g completes the motion: dgd is not dd', () => {
		press('d');
		press('g');
		expect(app.grammar.state.at).toBe('operatorG');
		press('d');
		expect(body()).toBe(NOTE.body);
		expect(app.grammar.state.at).toBe('idle');
	});

	it('the g prefix discards its own sequence too: gq does not close the pane', () => {
		press('g');
		press('q');
		expect(app.panes.length).toBe(1);
		expect(app.grammar.state.at).toBe('idle');
		press('g');
		press('d');
		expect(app.grammar.state.at).toBe('idle');
	});

	it('focusing another pane ends the insert session on the pane that owns it', () => {
		app.panes.push({ type: 'query', q: '', cur: 0 });
		press('c');
		press('c');
		expect(app.mode).toBe('insert');
		app.lendBuffer(pane(), () => 'typed into n1');

		app.setFocus(1);
		expect(app.mode).toBe('reader');
		expect(body()).toBe('typed into n1');
		app.setFocus(0);
		app.undoAtCursor();
		expect(body()).toBe(NOTE.body);
	});

	// The image outbox looks for the image's line in the doc and waits while a
	// save is stored, so a stored save must have the line from the paste on.
	it('a paste of an image stores the buffer of a session that is not bound to the doc', () => {
		press('i');
		let typed = NOTE.body;
		app.lendBuffer(pane(), () => typed, { bound: false });
		typed = `${NOTE.body}\n![](${'a'.repeat(32)}-4x2.png)`;

		app.storeBufferNow(pane());

		expect(stored()).toEqual([typed]);
		expect(body()).toBe(typed);
		app.exitEditor(typed);
	});

	it('a paste of an image stores nothing for a session that is bound to the doc', () => {
		press('i');
		let typed = NOTE.body;
		app.lendBuffer(pane(), () => typed, { bound: true });
		typed = `${NOTE.body}\nmore`;

		app.storeBufferNow(pane());

		expect(stored()).toEqual([]);
		app.exitEditor(typed);
	});

	// A store here would make the doc unwritable, and the editor would mount
	// with no binding to it.
	it('a paste of an image stores nothing before the editor has mounted', () => {
		press('i');
		let typed = NOTE.body;
		app.lendBuffer(pane(), () => typed, { early: true });
		typed = `${NOTE.body}\nmore`;

		app.storeBufferNow(pane());

		expect(stored()).toEqual([]);
		app.exitEditor(typed);
	});

	it('a paste of an image into another pane stores nothing', () => {
		app.panes.push({ type: 'query', q: '', cur: 0 });
		press('i');
		let typed = NOTE.body;
		app.lendBuffer(pane(), () => typed, { bound: false });
		typed = `${NOTE.body}\nmore`;

		app.storeBufferNow(app.panes[1]!);

		expect(stored()).toEqual([]);
		app.exitEditor(typed);
	});

	it('cc on the last stop leaves the cursor on the typed text, not the block above', () => {
		notes.all = [{ ...NOTE, body: 'a\n\nb\n\nc' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 2, closed: [] }];
		press('c');
		press('c');
		expect(applySeed(seedOf()!)).toBe('a\n\nb\n\n');
		app.exitEditor('a\n\nb\n\nZ');
		expect(body()).toBe('a\n\nb\n\nZ');
		expect(cursorLine()).toBe(4);
	});

	it('a click does not leave an armed operator loaded for the next keystroke', () => {
		press('2');
		press('d');
		app.setFocus(0);
		expect(app.grammar.state.at).toBe('idle');
		press('j');
		expect(body()).toBe(NOTE.body);
		expect(pane().cur).toBe(1);
	});

	it('D closes the focused pane and every pane right of it', () => {
		app.panes = [0, 1, 2, 3].map((i): NotePaneState => ({
			type: 'note',
			id: `n${i}`,
			cur: 0,
			closed: []
		}));
		app.setFocus(2);
		press('D');
		expect(app.panes.map((p) => (p as NotePaneState).id)).toEqual(['n0', 'n1']);
		expect(app.focus).toBe(1);
	});

	it('D on the leftmost pane empties the stack onto the rail', () => {
		app.panes = [0, 1].map((i): NotePaneState => ({
			type: 'note',
			id: `n${i}`,
			cur: 0,
			closed: []
		}));
		app.setFocus(0);
		press('D');
		expect(app.panes).toEqual([]);
		expect(app.railFocus).not.toBeNull();
	});

	it('D with nothing to close is a no-op, as q is — not a rail that refocuses itself', () => {
		app.panes = [];
		app.focus = 0;
		app.surface = null;
		press('D');
		expect(app.railFocus).toBeNull();
	});

	it('c is the change operator', () => {
		press('c');
		expect(app.grammar.state).toEqual({ at: 'operator', op: 'c', count: null, digits: '' });
		press('Escape');
		expect(app.grammar.state.at).toBe('idle');
	});

	it('`di` is not a command: it aborts, and does not fall through to insert mode', () => {
		press('d');
		press('i');
		expect(app.mode).toBe('reader');
		expect(app.grammar.state.at).toBe('idle');
		expect(body()).toBe(NOTE.body);
	});

	// Fold line 0 is falsy, so a fold line must be tested with `!== null`, never
	// with `if (foldLine)`.
	it('a parent list item on line 0 folds, unfolds, and folds its subtree', () => {
		notes.all = [{ ...NOTE, body: '- parent\n  - child\n- second' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		const visible = () => app.targetsOf(pane()).map((t) => t.line);
		expect(visible()).toEqual([0, 1, 2]);

		app.foldAtCursor();
		expect(pane().closed).toEqual([0]);
		expect(visible()).toEqual([0, 2]);

		app.toggleTreeAtCursor();
		expect(pane().closed).toEqual([]);

		app.foldAllAtFocus();
		expect(pane().closed).toEqual([0]);
		app.foldAllAtFocus();
		expect(pane().closed).toEqual([]);

		pane().cur = 1;
		app.foldAtCursor();
		expect(pane().closed).toEqual([0]);
		expect(cursorLine()).toBe(0);
	});

	it('a fold line that stops naming a fold is pruned, not left lying in wait', () => {
		pane().closed = [3, 6];
		press('i');
		// The session drops a1x. Line 3 is above the change, so the remap keeps it,
		// but it folds nothing.
		app.exitEditor('intro para\n\n- a\n  - a1\n  - a2\n- b\n  - b1');
		expect(pane().closed).toEqual([5]);
	});

	it.each([
		['an item that stays visible', 6, 6, 6],
		['the last item, onto the item that hides it', 7, 6, 6],
		['a nested item, onto the item that hides it', 4, 2, 2],
		['a paragraph', 0, 0, 0]
	])('folding every item keeps the cursor on %s', (_, line, folded, unfolded) => {
		pane().closed = [];
		pane().cur = app.targetsOf(pane()).findIndex((t) => t.line === line);
		app.foldAllAtFocus();
		expect(cursorLine()).toBe(folded);
		app.foldAllAtFocus();
		expect(cursorLine()).toBe(unfolded);
	});

	it('a fold-count chip click keeps the cursor on its own block', () => {
		pane().cur = 4;
		app.toggleFold(pane(), 3);
		expect(cursorLine()).toBe(5);
		app.toggleFold(pane(), 2);
		expect(cursorLine()).toBe(2);
	});

	it('a fold-count chip click never strands the cursor past the end of the buffer', () => {
		pane().cur = 5;
		app.toggleFold(pane(), 2);
		expect(pane().cur).toBe(2);
		expect(cursorLine()).toBe(6);
		press('o');
		expect(caretAt()).toBe(NOTE.body.length + 1 + 2);
		expect(applySeed(seedOf()!)).toBe(NOTE.body + '\n- ');
	});

	it('closing a pane mid-insert abandons the session without stranding its seed', () => {
		press('o');
		expect(body()).toBe(NOTE.body);
		app.closePane();
		expect(app.mode).toBe('reader');
		expect(body()).toBe(NOTE.body);
	});

	it('a session whose buffer is gone is abandoned, not half-applied', () => {
		pane().cur = 2;
		press('c');
		press('c');
		// stands in for a mounted collab editor, which writes the clear into the store
		app.applyDocBody('n1', applySeed(seedOf()!), 'edit');
		app.lendBuffer(pane(), () => applySeed(seedOf()!), { bound: true, seeded: true });
		expect(body()).toBe('intro para\n\n- a\n  - \n    - a1x\n  - a2\n- b\n  - b1');
		app.exitEditor(null);
		expect(app.mode).toBe('reader');
		expect(body()).toBe(NOTE.body);
	});

	// Saves stand in for the doc, which no note here has. A commit compares the
	// buffer with the session's base, not the store, because a collab session's
	// keystrokes reach the store live.

	it('i then Esc with nothing typed writes nothing — a save would bump updated_at', () => {
		press('i');
		app.exitEditor(NOTE.body);
		expect(stored()).toEqual([]);
	});

	it('o then Esc with nothing typed still PERSISTS the opened line', () => {
		press('o');
		const opened = applySeed(seedOf()!);
		app.exitEditor(opened);
		expect(stored()).toEqual([opened]);
		expect(body()).toBe(opened);
	});

	it('cc then Esc with nothing typed persists the emptied block', () => {
		pane().cur = 2;
		press('c');
		press('c');
		const emptied = applySeed(seedOf()!);
		app.exitEditor(emptied);
		expect(stored()).toEqual([emptied]);
	});

	it('i and A put the caret at the text and the end of the block, changing nothing', () => {
		pane().cur = 2;
		press('i');
		expect(caretAt()).toBe(20);
		expect(body()).toBe(NOTE.body);
		app.exitEditor(NOTE.body);
		press('A');
		expect(caretAt()).toBe(22);
		expect(body()).toBe(NOTE.body);
	});

	it('i on a paragraph still starts at column 0 — no marker to skip', () => {
		pane().cur = 0;
		press('i');
		expect(caretAt()).toBe(0);
	});

	it('O opens a line ABOVE the cursor block; o opens one below its whole content', () => {
		pane().cur = 2;
		press('O');
		expect(applySeed(seedOf()!)).toBe(
			'intro para\n\n- a\n  - \n  - a1\n    - a1x\n  - a2\n- b\n  - b1'
		);
		expect(caretAt()).toBe(20);
		app.exitEditor('intro para\n\n- a\n  - NEW\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		expect(cursorLine()).toBe(3);
	});

	it('o opens below the whole subtree of a closed fold, and lands there', () => {
		pane().closed = [2, 3, 6];
		pane().cur = 1;
		press('o');
		expect(applySeed(seedOf()!)).toBe(
			'intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n- \n- b\n  - b1'
		);
		app.exitEditor('intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n- NEW\n- b\n  - b1');
		expect(cursorLine()).toBe(6);
	});

	it('a count not consumed by its command dies with it', () => {
		press('2');
		press('i');
		expect(app.mode).toBe('insert');
		expect(app.grammar.state.at).toBe('idle');
	});
});

describe('dd / p / P keep the blank lines between blocks', () => {
	const body = () => notes.byId('n1')!.body;
	const load = (b: string, cur: number, closed: number[] = []) => {
		notes.all = [{ ...NOTE, body: b }];
		app.panes = [{ type: 'note', id: 'n1', cur, closed }];
	};
	const keys = (...ks: string[]) => ks.forEach((k) => press(k));

	beforeEach(() => {
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		resetStackMode();
		app.focus = 0;
	});

	it.each([
		'one',
		'one\n',
		'- a',
		'one\n\ntwo\n\nthree',
		'one\n\ntwo\n\nthree\n',
		'- a\n- b\n- c',
		'- a\n\n- b\n\n- c',
		'- a\n\n- b\n- c',
		'- a\n- b\n\n- c',
		'para\n\n- a\n- b\n\nend',
		'head\n\n- x\n\ntail',
		'# h\npara\n\nq',
		'one\n\n\ntwo',
		'1. one\n\n2. two\n3. three'
	])('dd then P on every block of %j restores it exactly', (original) => {
		load(original, 0);
		const stops = app.targetsOf(pane()).length;
		for (let cur = 0; cur < stops; cur++) {
			resetStackMode();
			load(original, cur);
			keys('d', 'd', 'P');
			expect([cur, body()]).toEqual([cur, original]);
		}
	});

	it.each([
		['one\n\ntwo\n\nthree', 0, 'two\n\none\n\nthree'],
		['- a\n- b\n- c', 0, '- b\n- a\n- c'],
		['- a\n\n- b\n\n- c', 0, '- b\n\n- a\n\n- c'],
		['- a\n\n- b\n- c', 0, '- b\n\n- a\n- c'],
		['one\n\n\ntwo', 0, 'two\n\n\none'],
		['one\n\ntwo\n\nthree', 1, 'one\n\nthree\n\ntwo'],
		['- a\n\n- b\n\n- c', 1, '- a\n\n- c\n\n- b'],
		['- a\n- b\n\n- c', 1, '- a\n\n- c\n- b'],
		['para\n\n- a\n- b\n\nend', 1, 'para\n\n- b\n- a\n\nend'],
		// the last block has nothing below it to swap with
		['one\n\ntwo\n\nthree', 2, 'one\n\ntwo\n\nthree'],
		['- a\n\n- b\n\n- c', 2, '- a\n\n- b\n\n- c'],
		['one', 0, 'one'],
		['one\n', 0, 'one\n']
	])('ddp on %j at stop %i gives %j', (original, cur, swapped) => {
		load(original, cur);
		keys('d', 'd', 'p');
		expect(body()).toBe(swapped);
		keys('u', 'u');
		expect(body()).toBe(original);
	});

	it('ddp moves a folded parent below the next item, not past the blank after it', () => {
		const original = 'intro\n\n- p\n  - c\n- s\n\n1. one';
		load(original, 1, [2]);
		keys('d', 'd', 'p');
		expect(body()).toBe('intro\n\n- s\n- p\n  - c\n\n1. one');
	});

	it.each([
		['head\n\n- x\n\ntail', 1, '- z', 'head\n\n- x\n- z\n\ntail'],
		['- a\n\n- b\n\n- c', 1, '- z', '- a\n\n- b\n- z\n\n- c'],
		['- a\n\n- b', 0, '- z', '- a\n- z\n\n- b'],
		['- a\n- b', 1, '- z', '- a\n- b\n- z'],
		['one\n\ntwo', 0, 'z', 'one\n\nz\n\ntwo'],
		['one\n\ntwo\n', 1, 'z', 'one\n\ntwo\n\nz\n'],
		// under a heading or paragraph the paste skips the blank line, and the item joins the list below
		['# H\n\n1. a\n2. b', 0, '1. z', '# H\n\n1. z\n2. a\n3. b'],
		['para\n\n- a\n- b', 0, '- z', 'para\n\n- z\n- a\n- b']
	])('p on %j at stop %i puts %j directly under it', (original, cur, line, pasted) => {
		load(original, cur);
		app.register = [line];
		press('p');
		expect(body()).toBe(pasted);
		expect(cursorLine()).toBe(pasted.split('\n').indexOf(line));
	});

	it('a list’s first item, cut and pasted under the heading above, rejoins its list', () => {
		load('# H\n\n- a\n- b', 1);
		keys('d', 'd', 'k', 'p');
		expect(body()).toBe('# H\n\n- a\n- b');
	});

	it('a paste of anything but the cut register pastes plainly', () => {
		load('- a\n\n- b\n\n- c', 0);
		keys('d', 'd');
		app.register = ['- a'];
		press('p');
		expect(body()).toBe('- b\n- a\n\n- c');
	});
});

describe('>> / << (indent and dedent)', () => {
	const body = () => notes.byId('n1')!.body;

	beforeEach(() => {
		notes.all = [NOTE];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [6] }];
		app.focus = 0;
	});

	it('>> takes the item and its children under the item above', () => {
		pane().cur = 5;
		press('>');
		press('>');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n  - b\n    - b1');
		expect(cursorLine()).toBe(6);
	});

	it('opens the fold the indent moved the item into, instead of hiding what moved', () => {
		pane().closed = [2, 3, 6];
		pane().cur = 2;
		press('>');
		press('>');
		expect(pane().closed).toEqual([3, 6]);
		expect(cursorLine()).toBe(6);
	});

	it('<< pulls the item and its children back out, one level', () => {
		pane().cur = 2;
		press('<');
		press('<');
		expect(body()).toBe('intro para\n\n- a\n- a1\n  - a1x\n  - a2\n- b\n  - b1');
		expect(cursorLine()).toBe(3);
	});

	it('opens the fold a dedent leaves the FOLLOWING item under', () => {
		pane().closed = [3, 6];
		pane().cur = 2;
		press('<');
		press('<');
		expect(body()).toBe('intro para\n\n- a\n- a1\n  - a1x\n  - a2\n- b\n  - b1');
		expect(pane().closed).toEqual([6]);
		expect(app.targetsOf(pane()).map((t) => t.line)).toContain(5);
	});

	it('refuses an indent that has no parent to nest under, writing nothing', () => {
		pane().cur = 1;
		press('>');
		press('>');
		expect(body()).toBe(NOTE.body);
		expect(app.lastChange).toBeNull();
		press('u');
		expect(body()).toBe(NOTE.body);
	});

	it('refuses a dedent at the top level', () => {
		pane().cur = 5;
		press('<');
		press('<');
		expect(body()).toBe(NOTE.body);
	});

	it('takes a motion and a count like any operator: >j over two stops', () => {
		pane().cur = 4;
		press('>');
		press('j');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n    - a2\n  - b\n    - b1');
	});

	it('a range ending mid-subtree still carries the rest of that subtree', () => {
		notes.all = [{ ...NOTE, body: '- p\n  - q\n  - a\n    - b\n    - c' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 2, closed: [] }];
		press('>');
		press('j');
		expect(body()).toBe('- p\n  - q\n    - a\n      - b\n      - c');
	});

	it('will not indent a `- x` line inside a fenced code block', () => {
		notes.all = [{ ...NOTE, body: '- a\n- b\n\n```yaml\n- x\n  - y\n```' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [] }];
		press('>');
		press('G');
		expect(body()).toBe('- a\n  - b\n\n```yaml\n- x\n  - y\n```');
	});

	it('. repeats the shift at the new cursor, and u walks each one back', () => {
		pane().cur = 5;
		press('>');
		press('>');
		press('.');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n    - b\n      - b1');
		press('u');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n  - b\n    - b1');
		press('u');
		expect(body()).toBe(NOTE.body);
	});

	it('never arms over a query pane: there is no outline there to move', () => {
		app.panes = [{ type: 'query', q: '', cur: 1 }];
		app.focus = 0;
		press('>');
		expect(app.grammar.state.at).toBe('idle');
	});
});

// A fold is keyed by its item's line, so every body write remaps the pane's
// closed set (app/folds.ts).
describe('folds survive edits above them', () => {
	const BODY = '- a\n  - a1\n- b\n  - b1';
	const body = () => notes.byId('n1')!.body;
	const stops = () => app.targetsOf(pane()).map((t) => t.line);

	beforeEach(() => {
		notes.all = [{ ...NOTE, body: BODY }];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [0, 2] }];
		app.focus = 0;
	});

	it('dd on a closed fold above an OPEN fold leaves the lower fold open', () => {
		pane().closed = [0];
		pane().cur = 0;
		press('d');
		press('d');
		expect(body()).toBe('- b\n  - b1');
		expect(pane().closed).toEqual([]);
		expect(stops()).toEqual([0, 1]);
	});

	it('dw on an open parent above a CLOSED fold leaves the lower fold closed', () => {
		pane().closed = [2];
		pane().cur = 0;
		press('d');
		press('w');
		expect(body()).toBe('- b\n  - b1');
		expect(pane().closed).toEqual([0]);
		expect(stops()).toEqual([0]);
	});

	it('typing inside a parent item’s own line keeps that item’s fold closed', () => {
		pane().closed = [0];
		pane().cur = 0;
		press('i');
		app.exitEditor('- a EDITED\n  - a1\n- b\n  - b1');
		expect(pane().closed).toEqual([0]);
		expect(stops()).toEqual([0, 2, 3]);
	});

	it('cc on an OPEN parent (one line for one line) keeps its fold open', () => {
		pane().closed = [2];
		pane().cur = 0;
		press('c');
		press('c');
		app.exitEditor('- \n  - a1\n- b\n  - b1');
		expect(body()).toBe('- \n  - a1\n- b\n  - b1');
		expect(pane().closed).toEqual([2]);
		expect(stops()).toEqual([0, 1, 2]);
	});

	it('cc on a CLOSED fold drops that fold and does not disturb a later one', () => {
		notes.all = [{ ...NOTE, body: '- a\n  - a1\n    - a1x\n- b\n  - b1' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [0, 3] }];
		press('c');
		press('c');
		expect(app.mode).toBe('insert');
		app.exitEditor('- \n- b\n  - b1');
		expect(body()).toBe('- \n- b\n  - b1');
		expect(pane().closed).toEqual([1]);
		expect(stops()).toEqual([0, 1]);
	});

	it('a committed body is pruned even when the store already held it (o + Esc)', () => {
		// A collab session's edits reach the store live, so exitEditor commits a
		// body the store already has.
		notes.all = [{ ...NOTE, body: '- a\n  - a1' }];
		// line 1 is a leaf, which a mid-session write can leave in `closed`
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [1] }];
		press('o');
		app.applyDocBody('n1', '- a\n  - a1\n- ', 'edit');
		expect(pane().closed).toEqual([1]);
		app.exitEditor(body());
		expect(body()).toBe('- a\n  - a1\n- ');
		expect(pane().closed).toEqual([]);
	});

	it('o + Esc leaves an empty sibling item, never a list-splitting blank', () => {
		pane().cur = 0;
		press('o');
		app.exitEditor('- a\n  - a1\n- \n- b\n  - b1');
		expect(body()).toBe('- a\n  - a1\n- \n- b\n  - b1');
		expect(pane().closed).toEqual([0, 3]);
		expect(stops()).toEqual([0, 2, 3]);
	});

	it('2u remaps folds exactly as u u does — a composite diff would swallow them', () => {
		// Each note gets its own id, because the undo tree is per note and outlives
		// the pane.
		const body6 = '- a\n  - a1\n- m\n  - m1\n- b\n  - b1';
		const run = (id: string, undo: () => void) => {
			notes.all = [{ ...NOTE, id, body: body6 }];
			app.panes = [{ type: 'note', id, cur: 0, closed: [0, 2, 4] }];
			press('d');
			press('d');
			expect(notes.byId(id)!.body).toBe('- m\n  - m1\n- b\n  - b1');
			pane().cur = 1;
			press('d');
			press('d');
			expect(notes.byId(id)!.body).toBe('- m\n  - m1');
			expect(pane().closed).toEqual([0]);
			undo();
			return { body: notes.byId(id)!.body, closed: [...pane().closed] };
		};
		const stepwise = run('u1', () => {
			app.undoAtCursor(1);
			app.undoAtCursor(1);
		});
		const composite = run('u2', () => app.undoAtCursor(2));
		expect(stepwise.body).toBe(body6);
		expect(stepwise.closed).toEqual([2, 4, 0]);
		expect(composite.body).toBe(body6);
		expect(composite.closed).toEqual(stepwise.closed);
	});

	it('x records an undo entry — u must revert a checkbox, not step past it', () => {
		notes.all = [{ ...NOTE, body: '- [ ] a\n- b\n- c' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 2, closed: [] }];
		press('d');
		press('d');
		expect(body()).toBe('- [ ] a\n- b');
		pane().cur = 0;
		press('x');
		expect(body()).toBe('- [x] a\n- b');
		press('u');
		expect(body()).toBe('- [ ] a\n- b');
		press('u');
		expect(body()).toBe('- [ ] a\n- b\n- c');
	});

	it('3x toggles three stops as one change, and `.` repeats all three', () => {
		notes.all = [{ ...NOTE, body: '- [ ] a\n- b\n- c\n- d' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		press('3');
		press('x');
		expect(body()).toBe('- [x] a\n- ~~b~~\n- ~~c~~\n- d');
		press('.');
		expect(body()).toBe('- [ ] a\n- b\n- c\n- d');
		press('u');
		expect(body()).toBe('- [x] a\n- ~~b~~\n- ~~c~~\n- d');
	});

	it('remaps every pane on the note, not just the focused one', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [0, 2] },
			{ type: 'note', id: 'n1', cur: 0, closed: [0, 2] }
		];
		app.focus = 0;
		press('d');
		press('d');
		expect(body()).toBe('- b\n  - b1');
		expect((app.panes[0] as NotePaneState).closed).toEqual([0]);
		expect((app.panes[1] as NotePaneState).closed).toEqual([0]);
	});

	it('u moves back a fold the change moved, and shuts again one it deleted', () => {
		pane().cur = 0;
		press('d');
		press('d');
		expect(pane().closed).toEqual([0]);
		press('u');
		expect(body()).toBe(BODY);
		expect(pane().closed).toEqual([2, 0]);
		expect(stops()).toEqual([0, 2]);
	});

	it('u brings a deleted shut subtree back folded, and redo takes it again', () => {
		pane().closed = [0];
		pane().cur = 0;
		press('d');
		press('w');
		expect(pane().closed).toEqual([]);
		press('u');
		expect(body()).toBe(BODY);
		expect(pane().closed).toEqual([0]);
		expect(stops()).toEqual([0, 2, 3]);
		app.redoAtCursor();
		expect(body()).toBe('- b\n  - b1');
		expect(pane().closed).toEqual([]);
		press('u');
		expect(pane().closed).toEqual([0]);
	});

	it('a remote edit around a shut fold keeps it on its surviving line', () => {
		pane().closed = [2];
		app.applyDocBody('n1', '- a\n  - a1 edited\n  - more\n- b\n  - b1 edited', 'edit');
		expect(pane().closed).toEqual([3]);
	});
});

describe('ordered-list renumbering (o / dd / p / `.` / u)', () => {
	const ORD = '1. one\n2. two\n3. three';
	const body = () => notes.byId('n1')!.body;
	const stops = () => app.targetsOf(pane()).map((t) => t.line);

	beforeEach(() => {
		notes.all = [{ ...NOTE, body: ORD }];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.focus = 0;
	});

	it('o seeds the NEXT ordinal, not a copy of the marker', () => {
		press('o');
		expect(seedOf()!.edit.insert).toBe('\n2. ');
	});

	it('O keeps the item’s own ordinal: the displaced line is renumbered at Esc instead', () => {
		pane().cur = 1;
		app.enterInsert('O');
		expect(seedOf()!.edit.insert).toBe('2. \n');
	});

	it('Esc settles the tail: o + typing renumbers the following siblings', () => {
		press('o');
		app.exitEditor('1. one\n2. x\n2. two\n3. three');
		expect(body()).toBe('1. one\n2. x\n3. two\n4. three');
		expect(cursorLine()).toBe(1);
	});

	it('one u reverts an o session: seed, typing and renumber together', () => {
		press('o');
		app.exitEditor('1. one\n2. x\n2. two\n3. three');
		press('u');
		expect(body()).toBe(ORD);
	});

	it('one u reverts an o session on the LAST item (no tail, no renumber entries)', () => {
		pane().cur = 2;
		press('o');
		app.exitEditor('1. one\n2. two\n3. three\n4. - bullet');
		expect(body()).toBe('1. one\n2. two\n3. three\n4. - bullet');
		press('u');
		expect(body()).toBe(ORD);
	});

	it('dd mid-list closes the gap: item 2 of three leaves 1. 2.', () => {
		pane().cur = 1;
		press('d');
		press('d');
		expect(body()).toBe('1. one\n2. three');
	});

	it('dd on the head leaves the new head its own ordinal, never pulled to 1', () => {
		press('d');
		press('d');
		expect(body()).toBe('2. two\n3. three');
	});

	it('dd then P restores the body byte-exactly', () => {
		pane().cur = 1;
		press('d');
		press('d');
		press('P');
		expect(body()).toBe(ORD);
	});

	it('p renumbers the pasted items and the tail below them', () => {
		press('y');
		press('y');
		press('p');
		expect(body()).toBe('1. one\n2. one\n3. two\n4. three');
	});

	it('one u reverts a dd and its renumber; Ctrl-r replays both', () => {
		pane().cur = 1;
		press('d');
		press('d');
		expect(body()).toBe('1. one\n2. three');
		press('u');
		expect(body()).toBe(ORD);
		app.redoAtCursor();
		expect(body()).toBe('1. one\n2. three');
	});

	it('`.` after o stays armed and renumbers at the new cursor', () => {
		press('o');
		app.exitEditor('1. one\n2. x\n2. two\n3. three');
		expect(app.lastChange).toEqual({ kind: 'open', how: 'o', lines: ['2. x'] });
		press('G');
		press('.');
		expect(body()).toBe('1. one\n2. x\n3. two\n4. three\n5. x');
	});

	it('a closed fold on a renumbered sibling parent survives the op and its undo', () => {
		const parented = '1. one\n2. two\n3. parent\n  - p1\n4. four';
		notes.all = [{ ...NOTE, body: parented }];
		app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [2] }];
		press('d');
		press('d');
		expect(body()).toBe('1. one\n2. parent\n  - p1\n3. four');
		expect(pane().closed).toEqual([1]);
		expect(stops()).toEqual([0, 1, 3]);
		press('u');
		expect(body()).toBe(parented);
		expect(pane().closed).toEqual([2]);
	});

	it('>> starts a sublist at 1 and closes the gap in the outer run', () => {
		pane().cur = 1;
		press('>');
		press('>');
		expect(body()).toBe('1. one\n  1. two\n2. three');
	});

	it('<< takes the next outer number; one u reverts the shift and its renumber', () => {
		const nested = '1. a\n  1. x\n2. b';
		notes.all = [{ ...NOTE, body: nested }];
		pane().cur = 1;
		press('<');
		press('<');
		expect(body()).toBe('1. a\n2. x\n3. b');
		press('u');
		expect(body()).toBe(nested);
	});

	it('<< on a middle child: the siblings below become its children and restart at 1', () => {
		notes.all = [{ ...NOTE, body: '1. a\n  1. x\n  2. y\n  3. z' }];
		pane().cur = 2;
		press('<');
		press('<');
		expect(body()).toBe('1. a\n  1. x\n2. y\n  1. z');
	});

	it('`.` repeats >> with its renumber: the next item joins the new sublist', () => {
		pane().cur = 1;
		press('>');
		press('>');
		pane().cur = 2;
		press('.');
		expect(body()).toBe('1. one\n  1. two\n  2. three');
	});
});

describe('`.` repeat', () => {
	const body = () => notes.byId('n1')!.body;

	beforeEach(() => {
		notes.all = [NOTE];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [2, 3, 6] }];
		app.focus = 0;
	});

	it('does nothing when no change has been made', () => {
		press('.');
		expect(body()).toBe(NOTE.body);
	});

	it('an insert session that typed nothing disarms `.`, it does not pass it through', () => {
		pane().cur = 1;
		press('d');
		press('d');
		const after = body();
		app.enterInsert('i');
		app.exitEditor(after);
		press('.');
		expect(body()).toBe(after);
	});

	it('…and `o` whose opened line is removed again leaves nothing to repeat', async () => {
		pane().cur = 1;
		press('d');
		press('d');
		const after = body();
		app.enterInsert('o');
		app.exitEditor(after);
		const saved = stored();
		press('.');
		await new Promise((r) => setTimeout(r, 0));
		expect(body()).toBe(after);
		expect(stored()).toEqual(saved);
	});

	it('a count reaches `c`, not just `d`: `2.` after `cw` cuts wider than `1.`', () => {
		const run = (n: number) => {
			notes.all = [NOTE];
			app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [2, 3, 6] }];
			app.focus = 0;
			app.lastChange = { kind: 'change', motion: 'w', count: null, lines: ['- z'] };
			app.repeatChange(n);
			return body();
		};
		expect(run(2)).not.toBe(run(1));
	});

	it('…and reaches `o`: `2.` after `o` opens the line twice', () => {
		const run = (n: number) => {
			notes.all = [NOTE];
			app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [2, 3, 6] }];
			app.focus = 0;
			app.lastChange = { kind: 'open', how: 'o', lines: ['- z'] };
			app.repeatChange(n);
			return body();
		};
		expect(run(2).split('- z')).toHaveLength(3);
		expect(run(1).split('- z')).toHaveLength(2);
	});

	it('repeats dd at the new cursor', () => {
		pane().cur = 1;
		press('d');
		press('d');
		expect(body()).toBe('intro para\n\n- b\n  - b1');
		press('.');
		expect(body()).toBe('intro para');
	});

	it('re-resolves the motion rather than replaying the old line range', () => {
		pane().closed = [3, 6];
		pane().cur = 2;
		press('d');
		press('w');
		expect(body()).toBe('intro para\n\n- a\n  - a2\n- b\n  - b1');
		// the cursor is on `- a2`, a leaf, so `dw` takes one line
		press('.');
		expect(body()).toBe('intro para\n\n- a\n- b\n  - b1');
	});

	it('a count replaces the recorded one, as vim does', () => {
		pane().closed = [6];
		press('d');
		press('d');
		press('2');
		press('.');
		expect(body()).toBe('    - a1x\n  - a2\n- b\n  - b1');
	});

	it('repeats p, and each repeat is its own undo unit', () => {
		pane().cur = 1;
		press('y');
		press('y');
		press('p');
		press('.');
		expect(body()).toBe(
			'intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n- a\n  - a1\n    - a1x\n  - a2\n- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1'
		);
		press('u');
		press('u');
		expect(body()).toBe(NOTE.body);
	});

	it('repeats x, the todo/strike toggle', () => {
		notes.all = [{ ...NOTE, body: '- [ ] one\n- [ ] two' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		press('x');
		press('j');
		press('.');
		expect(body()).toBe('- [x] one\n- [x] two');
	});

	it('repeats c with the text that was typed into it', () => {
		pane().closed = [];
		pane().cur = 1;
		press('c');
		press('c');
		app.exitEditor('intro para\n\n- ZZ\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		expect(body()).toBe('intro para\n\n- ZZ\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		pane().cur = 5;
		press('.');
		expect(body()).toBe('intro para\n\n- ZZ\n  - a1\n    - a1x\n  - a2\n- ZZ\n  - b1');
	});

	it('repeated onto a CLOSED fold, c takes the whole subtree — as dd does there', () => {
		pane().closed = [6];
		pane().cur = 1;
		press('c');
		press('c');
		app.exitEditor('intro para\n\n- ZZ\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		pane().cur = 5;
		press('.');
		expect(body()).toBe('intro para\n\n- ZZ\n  - a1\n    - a1x\n  - a2\n- ZZ');
	});

	it('repeats o with the line that was typed on it', () => {
		pane().cur = 1;
		press('o');
		app.exitEditor('intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n- NEW\n- b\n  - b1');
		expect(pane().cur).toBe(2);
		press('.');
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x\n  - a2\n- NEW\n- NEW\n- b\n  - b1');
	});

	it('repeats O above the cursor block', () => {
		pane().cur = 1;
		press('O');
		app.exitEditor('intro para\n\n- NEW\n- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		press('.');
		expect(body()).toBe('intro para\n\n- NEW\n- NEW\n- a\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
	});

	it('leaves `.` nothing to repeat after i or A — READER has no cursor inside a stop', () => {
		pane().cur = 1;
		press('d');
		press('d');
		press('i');
		app.exitEditor('- a EDITED\n  - a1\n    - a1x\n  - a2\n- b\n  - b1');
		const after = body();
		press('.');
		expect(body()).toBe(after);
	});

	it('refuses to repeat an `o` session that rewrote lines it did not open', () => {
		pane().cur = 0;
		press('o');
		app.exitEditor('intro para\nNEW\n\n- a\n  - a1\n    - a1x\n  - a2\n- REWRITTEN\n  - b1');
		const after = body();
		press('.');
		expect(body()).toBe(after);
	});

	it('an abandoned session leaves the previous change repeatable', () => {
		pane().cur = 1;
		press('d');
		press('d');
		press('o');
		app.exitEditor(null);
		expect(body()).toBe('intro para\n\n- b\n  - b1');
		press('.');
		expect(body()).toBe('intro para');
	});
});

describe('`.` repeat cannot replay a frozen position or a trimmed diff', () => {
	const body = () => notes.byId('n1')!.body;

	beforeEach(() => {
		notes.all = [NOTE];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [2, 3, 6] }];
		app.focus = 0;
		app.middleStop = null;
	});

	afterEach(() => {
		app.middleStop = null;
	});

	it('re-asks the window on every replay, never the stop it resolved to before', () => {
		pane().closed = [6];
		let middle = 5;
		const asked: number[] = [];
		app.middleStop = () => {
			asked.push(middle);
			return middle;
		};
		pane().cur = 4;
		app.operate('d', 'M', null);
		expect(body()).toBe('intro para\n\n- a\n  - a1\n    - a1x');

		middle = 1;
		pane().cur = 0;
		app.repeatChange();
		expect(body()).toBe('  - a1\n    - a1x');
		expect(asked).toEqual([5, 1]);
	});

	it('dM typed as keys cuts to the middle of the window', () => {
		pane().closed = [6];
		app.middleStop = () => 1;
		press('d');
		press('M');
		expect(body()).toBe('  - a1\n    - a1x\n  - a2\n- b\n  - b1');
	});

	it('a window motion whose window cannot be measured aborts, deleting nothing', () => {
		app.middleStop = () => null;
		pane().cur = 0;
		app.operate('d', 'M', null);
		expect(body()).toBe(NOTE.body);
	});

	it('`.` after c replays every typed line, not just the ones the diff kept', () => {
		notes.all = [{ ...NOTE, body: 'x\ny\n\nx\ny' }];
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		// `cc` on the first paragraph (both lines are one stop), retyped as `x`/`z`.
		// A line diff trims the shared leading `x` and would only record `['z']`.
		press('c');
		press('c');
		app.exitEditor('x\nz\n\nx\ny');
		expect(body()).toBe('x\nz\n\nx\ny');
		pane().cur = 1;
		press('.');
		expect(body()).toBe('x\nz\n\nx\nz');
	});

	it('refuses to repeat a `c` session that also rewrote a line outside its block', () => {
		pane().closed = [6];
		pane().cur = 1;
		press('c');
		press('c');
		app.exitEditor('intro para\n\n- ZZ\n  - a1\n    - a1x\n  - a2\n- REWRITTEN\n  - b1');
		const after = body();
		pane().cur = 5;
		press('.');
		expect(body()).toBe(after);
	});
});

describe('view persistence: saveView / init', () => {
	beforeEach(() => {
		localStorage.removeItem('ashtwin-view');
		sessionStorage.removeItem('ashtwin-view');
		notes.all = [NOTE, NOTE2];
		resetStackMode();
		app.init();
		app.panes = [];
		app.focus = 0;
		app.ws = 0;
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		localStorage.removeItem('ashtwin-view');
		sessionStorage.removeItem('ashtwin-view');
		notes.cached = false;
		vi.restoreAllMocks();
	});

	const savedIds = () =>
		(
			JSON.parse(localStorage.getItem('ashtwin-view')!) as { panes: { id?: string; q?: string }[] }
		).panes.map((p) => p.id ?? p.q);

	const tab = () => {
		const kept = new Map<string, string>();
		return {
			getItem: (k: string) => kept.get(k) ?? null,
			setItem: (k: string, v: string) => void kept.set(k, v),
			removeItem: (k: string) => void kept.delete(k)
		};
	};
	const n = (id: string): NotePaneState => ({ type: 'note', id, cur: 0, closed: [] });

	it('restores panes, cursors, folds and focus', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 2, closed: [2] },
			{ type: 'query', q: 'tag:x', cur: 1 }
		];
		app.focus = 1;
		app.saveView();
		app.init();
		expect(app.panes).toEqual([
			{ type: 'note', id: 'n1', cur: 2, closed: [2] },
			{ type: 'query', q: 'tag:x', cur: 1 }
		]);
		expect(app.focus).toBe(1);
	});

	it("a reload restores its own tab's view, and a new tab opens on the view saved last", () => {
		const a = tab();
		const b = tab();
		vi.stubGlobal('sessionStorage', a);
		app.panes = [n('n1')];
		app.saveView();
		vi.stubGlobal('sessionStorage', b);
		app.panes = [n('n2'), n('n1')];
		app.saveView();

		vi.stubGlobal('sessionStorage', a);
		app.init();
		expect(app.panes).toEqual([n('n1')]);

		vi.stubGlobal('sessionStorage', tab());
		app.init();
		expect(app.panes).toEqual([n('n2'), n('n1')]);
	});

	it('a reload that changes nothing leaves the view a new tab opens on', () => {
		const a = tab();
		vi.stubGlobal('sessionStorage', a);
		app.panes = [n('n1')];
		app.saveView();
		vi.stubGlobal('sessionStorage', tab());
		app.panes = [n('n2'), n('n1')];
		app.saveView();

		vi.stubGlobal('sessionStorage', a);
		app.init();
		// the page's $effect can save the same view twice
		app.saveView();
		app.saveView();
		expect(savedIds()).toEqual(['n2', 'n1']);

		app.openQuery('tag:x');
		app.saveView();
		expect(savedIds()).toEqual(['n1', 'tag:x']);
		app.closePane();
		app.saveView();
		expect(savedIds()).toEqual(['n1']);
	});

	it('drops a pane whose note is gone, keeping the rest and clamping focus', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		app.focus = 1;
		app.saveView();
		notes.all = [NOTE];
		app.init();
		expect(app.panes).toEqual([{ type: 'note', id: 'n1', cur: 0, closed: [] }]);
		expect(app.focus).toBe(0);
	});

	it('focus follows its pane left past dropped ones, rather than keeping its index', () => {
		app.panes = [
			{ type: 'note', id: 'n2', cur: 0, closed: [] },
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'query', q: 'tag:x', cur: 0 }
		];
		app.focus = 1;
		app.saveView();
		notes.all = [NOTE];
		app.init();
		expect(app.panes.length).toBe(2);
		expect(app.focus).toBe(0);
		expect(app.panes[app.focus]).toMatchObject({ type: 'note', id: 'n1' });
	});

	it('keeps a pane the offline copy lacks in the saved view, for a fetched corpus to restore', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 3, closed: [7] },
			{ type: 'query', q: 'tag:x', cur: 0 }
		];
		app.focus = 2;
		app.saveView();
		notes.all = [NOTE];
		notes.cached = true;
		app.init();
		expect(app.panes.map((p) => (p.type === 'note' ? p.id : p.q))).toEqual(['n1', 'tag:x']);
		expect(app.focus).toBe(1);
		app.saveView();
		expect(savedIds()).toEqual(['n1', 'n2', 'tag:x']);

		notes.all = [NOTE, NOTE2];
		notes.cached = false;
		app.init();
		expect(app.panes[1]).toEqual({ type: 'note', id: 'n2', cur: 3, closed: [] });
		expect(app.focus).toBe(2);
	});

	it('a held pane follows the pane before it, and the focus stays on its own pane', () => {
		app.panes = [
			{ type: 'query', q: 'tag:a', cur: 0 },
			{ type: 'note', id: 'n2', cur: 0, closed: [] },
			{ type: 'query', q: 'tag:b', cur: 0 }
		];
		app.focus = 2;
		app.saveView();
		notes.all = [NOTE];
		notes.cached = true;
		app.init();
		app.openQuery('tag:c');
		app.focusPane(app.panes[0]!);
		app.closePane();
		app.saveView();
		expect(savedIds()).toEqual(['n2', 'tag:b', 'tag:c']);
		expect(JSON.parse(localStorage.getItem('ashtwin-view')!).focus).toBe(1);
	});

	it('puts a held pane back once a fetched corpus has its note', () => {
		app.panes = [
			{ type: 'note', id: 'n2', cur: 0, closed: [] },
			{ type: 'note', id: 'n1', cur: 0, closed: [] }
		];
		app.focus = 1;
		app.saveView();
		notes.all = [NOTE];
		notes.cached = true;
		app.init();
		const focused = app.focused();
		app.settleHeld();
		expect(app.panes).toHaveLength(1);

		notes.all = [NOTE, NOTE2];
		notes.cached = false;
		app.settleHeld();
		expect(app.panes.map((p) => (p as NotePaneState).id)).toEqual(['n2', 'n1']);
		expect(app.focused()).toBe(focused);
	});

	it('a held pane takes its saved focus back, unless the user moved the focus', () => {
		const hold = () => {
			app.panes = [
				{ type: 'note', id: 'n1', cur: 0, closed: [] },
				{ type: 'query', q: 'tag:x', cur: 0 },
				{ type: 'note', id: 'n2', cur: 0, closed: [] }
			];
			app.focus = 2;
			app.saveView();
			notes.all = [NOTE];
			notes.cached = true;
			app.init();
			expect(app.focus).toBe(1);
		};
		hold();
		notes.all = [NOTE, NOTE2];
		app.settleHeld();
		expect(app.focused()).toMatchObject({ id: 'n2' });

		hold();
		app.setFocus(0);
		notes.all = [NOTE, NOTE2];
		app.settleHeld();
		expect(app.focus).toBe(0);
	});

	it('forgets a held pane a fetched corpus lacks', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		app.saveView();
		notes.all = [NOTE];
		notes.cached = true;
		app.init();
		notes.cached = false;
		app.settleHeld();
		app.saveView();
		expect(savedIds()).toEqual(['n1']);
	});

	it('puts a held pane back as soon as its row arrives, while others stay held in order', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] },
			{ type: 'note', id: 'n9', cur: 0, closed: [] },
			{ type: 'query', q: 'tag:x', cur: 0 }
		];
		app.saveView();
		notes.all = [NOTE];
		notes.cached = true;
		app.init();
		notes.all = [NOTE2, NOTE];
		app.settleHeld();
		expect(app.panes.map((p) => (p.type === 'note' ? p.id : p.q))).toEqual(['n1', 'n2', 'tag:x']);
		app.saveView();
		expect(savedIds()).toEqual(['n1', 'n2', 'n9', 'tag:x']);
	});

	it('a view whose every pane is held comes back with no pane added', () => {
		app.panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		app.focus = 1;
		app.saveView();
		notes.all = [];
		notes.cached = true;
		app.init();
		expect(app.panes).toEqual([]);
		app.saveView();
		expect(savedIds()).toEqual(['n1', 'n2']);
		expect(JSON.parse(localStorage.getItem('ashtwin-view')!).focus).toBe(1);

		notes.all = [NOTE, NOTE2];
		notes.cached = false;
		app.settleHeld();
		expect(app.panes.map((p) => (p.type === 'note' ? p.id : p.q))).toEqual(['n1', 'n2']);
		expect(app.focused()).toMatchObject({ id: 'n2' });
	});

	it('a view whose every pane is held falls back to the everything-query once they are all gone', () => {
		app.panes = [{ type: 'note', id: 'n2', cur: 0, closed: [] }];
		app.saveView();
		notes.all = [NOTE];
		notes.cached = true;
		app.init();
		notes.cached = false;
		app.settleHeld();
		expect(app.panes).toMatchObject([{ type: 'query', q: '' }]);
		expect(app.focus).toBe(0);
	});

	it('an emptied stack is a view too: zero panes come back, landed on the rail', () => {
		app.surface = null;
		app.panes = [];
		app.saveView();
		app.init();
		expect(app.panes).toEqual([]);
		expect(app.railFocus).not.toBeNull();
	});

	it('falls back to the everything-query when no saved pane survives', () => {
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.saveView();
		notes.all = [NOTE2];
		app.init();
		expect(app.panes).toMatchObject([{ type: 'query', q: '', cur: 1 }]);
	});

	it('rejects a view that is not exactly the saved shape', () => {
		localStorage.setItem(
			'ashtwin-view',
			'{"panes":[{"type":"note","id":5,"cur":0,"closed":[]}],"focus":0,"ws":0}'
		);
		app.init();
		expect(app.panes).toMatchObject([{ type: 'query', q: '' }]);
	});

	it('prunes fold lines the current body no longer names', () => {
		localStorage.setItem(
			'ashtwin-view',
			JSON.stringify({
				panes: [{ type: 'note', id: 'n1', cur: 0, closed: [2, 4] }],
				focus: 0,
				ws: 0
			})
		);
		app.init();
		expect((app.panes[0] as NotePaneState).closed).toEqual([2]);
	});

	it('restores a view saved with `open` folds as a pane with nothing closed', () => {
		localStorage.setItem(
			'ashtwin-view',
			JSON.stringify({ panes: [{ type: 'note', id: 'n1', cur: 2, open: [2] }], focus: 0, ws: 0 })
		);
		app.init();
		expect(app.panes).toEqual([{ type: 'note', id: 'n1', cur: 0, closed: [] }]);
	});

	it('restores a free-text query with its parked cursor', async () => {
		await swapped(notes);
		app.panes = [{ type: 'query', q: 'fixture', cur: 2 }];
		app.saveView();
		app.init();
		const pane = app.panes[0] as QueryPaneState;
		expect(pane).toEqual({ type: 'query', q: 'fixture', cur: 2 });
		expect(app.queryCur(pane)).toBe(2);
	});
});

describe('followAtCursor: Enter follows the first link, wiki or external', () => {
	const LINKS: Note = {
		id: 'lk',
		title: 'links',
		body: [
			'https://bare.example.com',
			'',
			'[titled](https://titled.example.com)',
			'',
			'[[Target]]',
			'',
			'See [[Wiki]] then [ext](https://ext.example.com)',
			'',
			'plain prose'
		].join('\n'),
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	};

	const opened: { href: string | null; target: string; rel: string }[] = [];

	beforeEach(() => {
		notes.all = [LINKS];
		app.panes = [{ type: 'note', id: 'lk', cur: 0, closed: [] }];
		app.focus = 0;
		opened.length = 0;
		vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
			this: HTMLAnchorElement
		) {
			opened.push({ href: this.getAttribute('href'), target: this.target, rel: this.rel });
		});
	});
	afterEach(() => vi.restoreAllMocks());

	const at = (line: number) => {
		const p = app.panes[0] as NotePaneState;
		p.cur = app.targetsOf(p).findIndex((t) => t.line === line);
	};

	it('opens a bare autolink in a new tab', () => {
		at(0);
		app.followAtCursor();
		expect(opened).toEqual([
			{ href: 'https://bare.example.com', target: '_blank', rel: 'noopener noreferrer' }
		]);
	});

	it('opens a [titled](url) link in a new tab', () => {
		at(2);
		app.followAtCursor();
		expect(opened).toEqual([
			{ href: 'https://titled.example.com', target: '_blank', rel: 'noopener noreferrer' }
		]);
	});

	it('still follows a wikilink', () => {
		const follow = vi.spyOn(app, 'followTitle').mockImplementation(() => {});
		at(4);
		app.followAtCursor();
		expect(follow).toHaveBeenCalledWith('Target', false);
		expect(opened).toEqual([]);
	});

	it('follows the leftmost link when a wikilink precedes an external one', () => {
		const follow = vi.spyOn(app, 'followTitle').mockImplementation(() => {});
		at(6);
		app.followAtCursor();
		expect(follow).toHaveBeenCalledWith('Wiki', false);
		expect(opened).toEqual([]);
	});

	it('does nothing on a stop with no link', () => {
		const follow = vi.spyOn(app, 'followTitle').mockImplementation(() => {});
		at(8);
		app.followAtCursor();
		expect(opened).toEqual([]);
		expect(follow).not.toHaveBeenCalled();
	});
});

describe('following a link to a page only a stub names', () => {
	const WALK: Note = { ...NOTE, id: 'walk', title: 'Beach walk', body: 'to the [[Tidepools]]' };
	const TIDEPOOLS: Note = { ...NOTE2, id: 'tp', owner: 'u-mira', title: 'Tidepools' };
	const realDiscover = notes.discover;
	let asked: [string, string][];

	beforeEach(() => {
		notes.all = [WALK];
		app.panes = [{ type: 'note', id: 'walk', cur: 0, closed: [] }];
		app.focus = 0;
		asked = [];
		notes.discover = async (title, from) => {
			asked.push([title, from]);
			if (title !== 'Tidepools') return null;
			notes.insertLocal(TIDEPOOLS);
			return TIDEPOOLS;
		};
	});
	afterEach(() => {
		notes.discover = realDiscover;
	});

	it('discovers it from the focused note and opens it', async () => {
		app.followTitle('Tidepools');
		await vi.waitFor(() =>
			expect(app.panes.map((p) => (p as NotePaneState).id)).toEqual(['walk', 'tp'])
		);
		expect(asked).toEqual([['Tidepools', 'walk']]);
		expect(app.focus).toBe(1);
	});

	it('opens nothing and creates nothing when discovery finds nothing', async () => {
		const create = vi.spyOn(notes, 'create');
		app.followTitle('Sandbar');
		await vi.waitFor(() => expect(asked).toEqual([['Sandbar', 'walk']]));
		await Promise.resolve();
		expect(app.panes).toHaveLength(1);
		expect(create).not.toHaveBeenCalled();
		create.mockRestore();
	});

	it('opens beside the focus when the focus moved while discovery was out', () =>
		atWidth(1440, async () => {
			notes.all = [WALK, NOTE2];
			app.panes = [
				{ type: 'note', id: 'walk', cur: 0, closed: [] },
				{ type: 'note', id: 'n2', cur: 0, closed: [] }
			];
			app.focus = 0;
			app.followTitle('Tidepools');
			app.setFocus(1);
			await vi.waitFor(() => expect(app.panes).toHaveLength(3));
			expect(app.focus).toBe(1);
			expect(app.panes[2]).toMatchObject({ id: 'tp' });
		}));

	it('slides over to it in a one-pane window', () =>
		atWidth(900, async () => {
			notes.all = [WALK, NOTE2];
			app.panes = [
				{ type: 'note', id: 'walk', cur: 0, closed: [] },
				{ type: 'note', id: 'n2', cur: 0, closed: [] }
			];
			app.focus = 0;
			app.followTitle('Tidepools');
			app.setFocus(1);
			await vi.waitFor(() => expect(app.panes).toHaveLength(3));
			expect(app.focus).toBe(2);
			expect(app.layout.ws).toBe(2);
		}));
});

describe('Shift-Enter follows into a fresh stack', () => {
	const note = (id: string, title: string, body: string): Note => ({
		id,
		title,
		body,
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	});
	const LINKER = note('lk', 'Linker', '[[Target]]\n\n[[Other]]\n\nhttps://bare.example.com');
	const TARGET = note('tg', 'Target', 'quarry');
	const OTHER = note('ot', 'Other', 'sibling');
	const SELF = note('sf', 'Self', '[[Self]]');
	const FILLER_A = note('fa', 'Filler A', 'nothing links here');
	const FILLER_B = note('fb', 'Filler B', 'nor here');

	const notePane = (id: string): NotePaneState => ({ type: 'note', id, cur: 0, closed: [] });
	const ids = () => app.panes.map((p) => (p.type === 'note' ? p.id : 'query'));
	const at = (line: number) => {
		const p = app.focused() as NotePaneState;
		p.cur = app.targetsOf(p).findIndex((t) => t.line === line);
	};

	beforeEach(() => {
		notes.all = [LINKER, TARGET, OTHER, SELF, FILLER_A, FILLER_B];
		resetStackMode();
		// a stale n/N highlight would send Enter to a DOM lookup that finds nothing here
		app.linkIdx = -1;
		app.panes = [notePane('lk'), notePane('fa'), notePane('fb')];
		app.focus = 0;
		at(0);
	});
	afterEach(() => vi.restoreAllMocks());

	it('closes every pane right of focus and opens the target as the only one', () => {
		press('Enter', { shiftKey: true });
		expect(ids()).toEqual(['lk', 'tg']);
		expect(app.focus).toBe(1);
	});

	it('walking links from one pane holds the stack at that pane plus one', () => {
		press('Enter', { shiftKey: true });
		press('h');
		at(2);
		press('Enter', { shiftKey: true });
		expect(ids()).toEqual(['lk', 'ot']);
		expect(app.focus).toBe(1);
	});

	it('claims the keystroke, so a link the mouse left focused cannot follow twice', () => {
		expect(press('Enter', { shiftKey: true }).defaultPrevented).toBe(true);
		expect(press('Enter').defaultPrevented).toBe(true);
	});

	it('plain Enter still accretes', () => {
		press('Enter');
		expect(ids()).toEqual(['lk', 'tg', 'fa', 'fb']);
		expect(app.focus).toBe(1);
	});

	it('collapses onto a target already open to the right, pane object intact', () => {
		app.panes = [notePane('lk'), notePane('fa'), notePane('tg')];
		// `panes` is a $state proxy, so the literal assigned isn't the object it returns
		const target = app.panes[2];
		app.focus = 0;
		at(0);
		press('Enter', { shiftKey: true });
		expect(ids()).toEqual(['lk', 'tg']);
		expect(app.panes[1]).toBe(target);
		expect(app.focus).toBe(1);
	});

	it('leaves a target open to the LEFT alone and opens a second pane for it', () => {
		app.panes = [notePane('tg'), notePane('lk'), notePane('fa')];
		const target = app.panes[0];
		app.focus = 1;
		at(0);
		press('Enter', { shiftKey: true });
		expect(ids()).toEqual(['tg', 'lk', 'tg']);
		expect(app.focus).toBe(2);
		expect(app.panes[2]).not.toBe(target);
	});

	it('keeps the copy to the RIGHT when a duplicate of the target sits left of focus', () => {
		app.panes = [notePane('tg'), notePane('lk'), notePane('fa'), notePane('tg')];
		const right = app.panes[3];
		app.focus = 1;
		at(0);
		press('Enter', { shiftKey: true });
		expect(ids()).toEqual(['tg', 'lk', 'tg']);
		expect(app.panes[2]).toBe(right);
		expect(app.focus).toBe(2);
	});

	it('a self link collapses the stack onto the pane already showing it', () => {
		app.panes = [notePane('sf'), notePane('fa')];
		app.focus = 0;
		at(0);
		press('Enter', { shiftKey: true });
		expect(ids()).toEqual(['sf']);
		expect(app.focus).toBe(0);
	});

	it('opens a query hit into a fresh stack, where plain Enter accretes', () => {
		app.panes = [{ type: 'query', q: 'quarry', cur: 1 }, notePane('fa')];
		app.focus = 0;
		press('Enter', { shiftKey: true });
		expect(ids()).toEqual(['query', 'tg']);
		expect(app.focus).toBe(1);

		app.panes = [{ type: 'query', q: 'quarry', cur: 1 }, notePane('fa')];
		app.focus = 0;
		press('Enter');
		expect(ids()).toEqual(['query', 'tg', 'fa']);
	});

	it('on the query field Shift-Enter edits the query, closing nothing', () => {
		const edit = vi.spyOn(app, 'editQuery').mockImplementation(() => {});
		app.panes = [{ type: 'query', q: 'quarry', cur: 0 }, notePane('fa')];
		app.focus = 0;
		press('Enter', { shiftKey: true });
		expect(edit).toHaveBeenCalledTimes(1);
		expect(ids()).toEqual(['query', 'fa']);
	});

	it('an external link opens in a tab and leaves the stack alone', () => {
		const opened: string[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
			this: HTMLAnchorElement
		) {
			opened.push(this.href);
		});
		at(4);
		press('Enter', { shiftKey: true });
		expect(opened).toEqual(['https://bare.example.com/']);
		expect(ids()).toEqual(['lk', 'fa', 'fb']);
	});
});

// HintMode reads a link's stack index from its pane's `data-idx`.
describe('hint chips follow from the pane the link is in', () => {
	const LINKER: Note = {
		id: 'lk',
		title: 'Linker',
		body: '[[Target]]',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	};
	const TARGET: Note = { ...LINKER, id: 'tg', title: 'Target', body: 'quarry' };
	const FILLER: Note = { ...LINKER, id: 'fa', title: 'Filler A', body: 'nothing here' };
	const FILLER_B: Note = { ...LINKER, id: 'fb', title: 'Filler B', body: 'nor here' };

	let stack: HTMLDivElement;

	// The panes are wide enough to hint; hints.svelte.ts skips narrower ones.
	beforeEach(() => {
		notes.all = [LINKER, TARGET, FILLER, FILLER_B];
		resetStackMode();
		app.linkIdx = -1;
		app.panes = [
			{ type: 'note', id: 'fa', cur: 0, closed: [] },
			{ type: 'note', id: 'lk', cur: 0, closed: [] },
			{ type: 'note', id: 'fb', cur: 0, closed: [] }
		];
		app.focus = 0;
		stack = document.createElement('div');
		stack.innerHTML = ['fa', 'lk', 'fb']
			.map(
				(id, i) =>
					`<div class="pane" data-idx="${i}" style="width:500px"><div class="body">${
						id === 'lk' ? '<a class="wikilink" data-title="Target" href="#">Target</a>' : 'no links'
					}</div></div>`
			)
			.join('');
		document.body.append(stack);
	});
	afterEach(() => stack.remove());

	const takeChip = (init: KeyboardEventInit) => {
		const hints = new HintMode(app);
		expect(hints.chips.map((c) => c.letter)).toEqual(['a']);
		hints.onKey(new KeyboardEvent('keydown', { key: 'a', ...init }));
	};

	it('replaces right of the pane holding the LINK, not right of focus', () => {
		takeChip({ shiftKey: true });
		expect(app.panes.map((p) => (p.type === 'note' ? p.id : 'query'))).toEqual(['fa', 'lk', 'tg']);
		expect(app.focus).toBe(2);
	});

	it('opens beside that same pane without Shift, closing nothing', () => {
		takeChip({});
		expect(app.panes.map((p) => (p.type === 'note' ? p.id : 'query'))).toEqual([
			'fa',
			'lk',
			'tg',
			'fb'
		]);
		expect(app.focus).toBe(2);
	});

	// Stack.svelte keeps a pane's node where it was first drawn, so after H or L
	// the DOM's order isn't the stack's.
	it('letters the stack left to right, whatever order the DOM holds the panes in', () => {
		stack.innerHTML = [2, 0, 1]
			.map(
				(i) =>
					`<div class="pane" data-idx="${i}" style="width:500px"><div class="body"><a class="wikilink" data-title="Target" href="#">Target</a></div></div>`
			)
			.join('');
		const linkAt = (i: number) => {
			const r = stack.querySelector(`[data-idx="${i}"] a`)!.getBoundingClientRect();
			return r.top + r.height / 2;
		};
		const hints = new HintMode(app);
		expect(hints.chips.map((c) => [c.letter, c.y])).toEqual([
			['a', linkAt(0)],
			['s', linkAt(1)],
			['d', linkAt(2)]
		]);
		hints.onKey(new KeyboardEvent('keydown', { key: 'a' }));
		expect(app.panes.map((p) => (p.type === 'note' ? p.id : 'query'))).toEqual([
			'fa',
			'tg',
			'lk',
			'fb'
		]);
		expect(app.focus).toBe(1);
	});
});

describe(';n: promote a line into a note', () => {
	const PROMO = ['intro para', '', '- ship the index', '  - a child', '- call the dentist'].join(
		'\n'
	);
	const body = () => notes.byId('n1')!.body;
	const line = (n: number) => body().split('\n')[n];
	let minted: string[];

	beforeEach(() => {
		minted = [];
		notes.all = [{ ...NOTE, body: PROMO }];
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		notes.create = async ({ title }) => {
			minted.push(title);
			const made: Note = {
				id: `made${minted.length}`,
				title,
				body: '',
				tags: [],
				created_at: '2026-02-01T00:00:00Z',
				updated_at: '2026-02-01T00:00:00Z'
			};
			notes.all = [made, ...notes.all];
			return made;
		};
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [2] }];
		app.focus = 0;
		// two panes wide, where the focus stays put
		was = app.viewport;
		app.setViewport(1440, 900);
	});

	let was = app.viewport;
	afterEach(() => app.setViewport(was.w, was.h));

	const promoted = () => vi.waitFor(() => expect(app.panes.length).toBe(2));

	it('links the line, mints the note it names, and opens it to the right', async () => {
		press(';');
		expect(app.grammar.showcmd).toBe(';');
		press('n');
		expect(line(2)).toBe('- [[ship the index]]');
		expect(minted).toEqual(['ship the index']);
		await promoted();
		expect(app.panes[1]).toMatchObject({ type: 'note', id: 'made1' });
	});

	it('leaves the focus and the cursor on the line it came from', async () => {
		press(';');
		press('n');
		await promoted();
		expect(app.focus).toBe(0);
		expect(cursorLine()).toBe(2);
	});

	it('slides the reading window to show the new note beside the focus', async () => {
		notes.all = [...notes.all, NOTE2];
		app.panes = [
			{ type: 'note', id: 'n2', cur: 0, closed: [] },
			{ type: 'note', id: 'n1', cur: 1, closed: [2] }
		];
		app.setFocus(1);
		expect(app.layout).toMatchObject({ k: 2, ws: 0 });
		press(';');
		press('n');
		await vi.waitFor(() => expect(app.panes.length).toBe(3));
		expect(app.focus).toBe(1);
		expect(app.layout.ws).toBe(1);
	});

	it('slides over to the new note in a one-pane window, and h comes back to the line', () =>
		atWidth(900, async () => {
			expect(app.layout.k).toBe(1);
			press(';');
			press('n');
			await promoted();
			expect(app.focus).toBe(1);
			expect(app.layout.ws).toBe(1);
			press('h');
			expect(app.focus).toBe(0);
			expect(app.layout.ws).toBe(0);
			expect(cursorLine()).toBe(2);
		}));

	it('leaves a one-pane window on an editor opened before the note landed', () =>
		atWidth(900, async () => {
			const create = notes.create;
			let land = () => {};
			notes.create = (input) => new Promise((done) => (land = () => done(create(input))));
			press(';');
			press('n');
			press('i');
			expect(app.insertPane).toBe(pane());
			land();
			await promoted();
			expect(app.focus).toBe(0);
			expect(app.layout.ws).toBe(0);
			expect(app.insertPane).toBe(pane());
			app.exitEditor(null);
		}));

	it('leaves a one-pane window on a title being typed', () =>
		atWidth(900, async () => {
			const create = notes.create;
			let land = () => {};
			notes.create = (input) => new Promise((done) => (land = () => done(create(input))));
			press(';');
			press('n');
			app.giveTitle(pane(), 'half a ti');
			land();
			await promoted();
			expect(app.focus).toBe(0);
			expect(app.layout.ws).toBe(0);
		}));

	it('focuses a note that lands after its stack was emptied, taking the keyboard from the rail', async () => {
		const create = notes.create;
		let land = () => {};
		notes.create = (input) => new Promise((done) => (land = () => done(create(input))));
		press(';');
		press('n');
		press('D');
		expect(app.railFocus).not.toBeNull();
		land();
		await vi.waitFor(() => expect(app.panes).toMatchObject([{ type: 'note', id: 'made1' }]));
		expect(app.focus).toBe(0);
		expect(app.railFocus).toBeNull();
	});

	it('u restores the line', async () => {
		press(';');
		press('n');
		await promoted();
		press('u');
		expect(body()).toBe(PROMO);
	});

	it('links an existing note by title instead of minting a second one', async () => {
		notes.all = [...notes.all, { ...NOTE2, id: 'old', title: 'Ship The Index' }];
		press(';');
		press('n');
		expect(line(2)).toBe('- [[ship the index]]');
		expect(minted).toEqual([]);
		await promoted();
		expect(app.panes[1]).toMatchObject({ id: 'old' });
	});

	it('mints the note an already-linked line points at, without touching the line', async () => {
		notes.all = [{ ...NOTE, body: '- [[dangling]]' }];
		pane().cur = 0;
		press(';');
		press('n');
		expect(body()).toBe('- [[dangling]]');
		expect(minted).toEqual(['dangling']);
		await promoted();
		expect(app.lastChange).toBeNull();
	});

	it('keeps a promoted parent’s fold: the rewrite is one line for one line', async () => {
		press(';');
		press('n');
		await promoted();
		expect(pane().closed).toEqual([2]);
		expect(app.targetsOf(pane()).map((t) => t.line)).toEqual([0, 2, 4]);
	});

	it('. promotes the line the cursor is on now', async () => {
		press(';');
		press('n');
		await promoted();
		pane().cur = 2;
		press('.');
		expect(line(4)).toBe('- [[call the dentist]]');
		expect(minted).toEqual(['ship the index', 'call the dentist']);
	});

	it('says so when the create fails, and ;n on the linked line is the retry', async () => {
		notes.create = async () => {
			throw new Error('offline');
		};
		press(';');
		press('n');
		await vi.waitFor(() => expect(notice.text).toBe("couldn't create note"));
		expect(app.panes.length).toBe(1);
		expect(line(2)).toBe('- [[ship the index]]');
		notice.flash('');
		notice.text = null;
	});

	// md.ts reads `[[a[b]]` as a link to `a[b`, and ;n leaves a linked line as it
	// is, so a note minted under a cleaned title would leave the link dangling.
	it('refuses a line naming a title no note can take, and says why', () => {
		notes.all = [{ ...NOTE, body: '- [[a[b]]' }];
		pane().cur = 0;
		press(';');
		press('n');
		expect(body()).toBe('- [[a[b]]');
		expect(minted).toEqual([]);
		expect(app.panes.length).toBe(1);
		expect(notice.text).toBe(TITLE_CHARS_NOTICE);
		notice.clear();
	});

	it('says the same of a plain line carrying one', () => {
		notes.all = [{ ...NOTE, body: '- ship the index | ask Dana' }];
		pane().cur = 0;
		press(';');
		press('n');
		expect(body()).toBe('- ship the index | ask Dana');
		expect(minted).toEqual([]);
		expect(notice.text).toBe(TITLE_CHARS_NOTICE);
		notice.clear();
	});

	it('refuses a line with no word in it to name a note, and mints nothing', () => {
		notes.all = [{ ...NOTE, body: '---' }];
		pane().cur = 0;
		press(';');
		press('n');
		expect(body()).toBe('---');
		expect(minted).toEqual([]);
		expect(app.panes.length).toBe(1);
	});

	it('; is a prefix: an unmapped key past it does nothing, and is swallowed', () => {
		press(';');
		expect(press('z').defaultPrevented).toBe(true);
		expect(body()).toBe(PROMO);
		expect(app.grammar.showcmd).toBe('');
	});

	it('leaves the fold keys alone: ␣ folds, ⇧␣ toggles the subtree', () => {
		press(' ');
		expect(pane().closed).toEqual([]);
		press(' ', { shiftKey: true });
		expect(pane().closed).toEqual([2]);
	});

	// setFocus commits an open insert session, so opening the pane when the
	// create returns must not take the focus.
	it('opens the pane without disturbing an insert session started meanwhile', async () => {
		let land: (made: Note) => void = () => {};
		notes.create = ({ title }) =>
			new Promise<Note>((resolve) => {
				land = resolve;
				minted.push(title);
			});
		press(';');
		press('n');
		press('o');
		const editing = app.insertPane;
		expect(editing).not.toBeNull();
		land({ ...NOTE, id: 'made1', title: 'ship the index', body: '' });
		await vi.waitFor(() => expect(app.panes.length).toBe(2));
		expect(app.insertPane).toBe(editing);
		expect(app.mode).toBe('insert');
		expect(app.focus).toBe(0);
	});

	it('opens the note a held title names: the create answers it with a 200', async () => {
		const elsewhere: Note = { ...NOTE2, id: 'remote', owner: 'u-mira', title: 'ship the index' };
		notes.create = async ({ title }) => {
			minted.push(title);
			notes.all = [...notes.all, elsewhere];
			return elsewhere;
		};
		press(';');
		press('n');
		await vi.waitFor(() => expect(app.panes.length).toBe(2));
		expect(app.panes[1]).toMatchObject({ id: 'remote' });
		expect(minted).toEqual(['ship the index']);
		expect(notice.text).toBeNull();
	});

	it('says so when the create fails', async () => {
		notes.create = async () => {
			throw new ApiError(409, 'title taken');
		};
		press(';');
		press('n');
		await vi.waitFor(() => expect(notice.text).toBe("couldn't create note"));
		expect(app.panes.length).toBe(1);
	});
});

describe('a write nobody else can rescue says so', () => {
	const realUpdate = notes.update;
	const realDelete = notes.delete;

	beforeEach(() => {
		notes.all = [NOTE];
		resetStackMode();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [6] }];
		app.focus = 0;
	});
	afterEach(() => {
		notes.update = realUpdate;
		notes.delete = realDelete;
		notice.flash('');
		notice.text = null;
	});

	it('flashes when a stored save cannot be sent', async () => {
		vi.mocked(notes.state).mockRejectedValueOnce(new Error('offline'));
		press('x');
		await vi.waitFor(() => expect(notice.text).toBe("couldn't save note"));
		expect(stored()).toHaveLength(1);
	});

	it('keeps the stored body through a corpus fetch that predates it', async () => {
		press('x');
		const edited = notes.byId('n1')!.body;
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
			String(input) === '/api/notes'
				? Response.json({ notes: [NOTE], cursor: 1 })
				: new Response(null, { status: 503 })
		);
		await notes.refresh();
		expect(notes.byId('n1')!.body).toBe(edited);
		vi.mocked(globalThis.fetch).mockRestore();
	});

	it('says nothing while the save is on its way', async () => {
		press('x');
		await vi.waitFor(() => expect(notes.byId('n1')!.body).not.toBe(NOTE.body));
		expect(notice.text).toBeNull();
	});

	it('flashes when the delete is refused, and keeps the pane', async () => {
		notes.delete = async () => {
			throw new Error('offline');
		};
		app.deleteNote('n1');
		await vi.waitFor(() => expect(notice.text).toBe("couldn't delete note"));
		expect(app.panes.length).toBe(1);
	});
});

describe('closing an empty note throws it away', () => {
	let discard: MockInstance<typeof notes.discard>;

	beforeEach(() => {
		resetStackMode();
		notes.all = [];
		app.panes = [];
		discard = vi.spyOn(notes, 'discard');
	});
	afterEach(() => discard.mockRestore());

	const skeleton = () => {
		app.newNote();
		return (app.panes[app.focus] as NotePaneState).id;
	};

	it('drops an unwritten skeleton without asking the server', async () => {
		const id = skeleton();
		app.closePane();
		expect(discard).toHaveBeenCalledWith(id, false);
		expect(notes.byId(id)).toBeUndefined();
		await vi.waitFor(() => expect(isMinted(id)).toBe(false));
	});

	it('asks the server nothing for a title typed and erased, which made no row', async () => {
		const id = skeleton();
		const doc = acquireDoc(id);
		try {
			await doc.whenReady;
			writeTyping(id, 'Tide');
			writeTyping(id, '');
			app.closePane();
			expect(discard).toHaveBeenCalledWith(id, false);
		} finally {
			doc.release();
		}
	});

	it('sends a deleted note no second delete, however empty its doc', async () => {
		vi.spyOn(globalThis, 'fetch').mockImplementation(
			async (_input, init) => new Response(null, { status: init?.method === 'DELETE' ? 204 : 503 })
		);
		const id = skeleton();
		const doc = acquireDoc(id);
		try {
			await doc.whenReady;
			app.deleteNote(id);
			await vi.waitFor(() => expect(app.panes).toHaveLength(0));
			expect(discard).not.toHaveBeenCalled();
		} finally {
			doc.release();
			vi.mocked(globalThis.fetch).mockRestore();
		}
	});

	it('keeps a note the discard kept minted, so it can still create', async () => {
		discard.mockImplementation(async () => false);
		const id = skeleton();
		app.closePane();
		await discard.mock.results[0]!.value;
		expect(isMinted(id)).toBe(true);
		forgetMinted([id]);
	});

	it('keeps an empty note another pane still shows', () => {
		const id = skeleton();
		app.panes = [...app.panes, { type: 'note', id, cur: 0, closed: [] }];
		app.closePane();
		expect(discard).not.toHaveBeenCalled();
	});

	it('keeps a server note whose doc is not loaded, however empty its row looks', () => {
		notes.all = [{ ...NOTE, id: 'e1', title: 'untitled', body: '' }];
		app.panes = [{ type: 'note', id: 'e1', cur: 0, closed: [] }];
		app.focus = 0;
		app.closePane();
		expect(discard).not.toHaveBeenCalled();
		expect(notes.byId('e1')).toBeDefined();
	});
});
