import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';

import { blockBounds, lineStart } from '$lib/notes/edit';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import type { BlockIntent } from './block-editor';
import { handleKeydown } from './keys';
import { prefs } from './prefs.svelte';
import { RailFocus } from './surfaces/rail.svelte';
import { app, type InsertSession, type NotePaneState, type QueryPaneState } from './state.svelte';

// Line numbers of `NOTE`:
//   0  intro para
//   2  - a        folds at 2
//   3    - a1
//   4  - b
//   6  1. one
//   7  2. two
//   8  3. three
const NOTE: Note = {
	id: 'n1',
	title: 'modeless fixture',
	body: 'intro para\n\n- a\n  - a1\n- b\n\n1. one\n2. two\n3. three',
	tags: ['t1'],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

const TASK: Note = {
	id: 'n2',
	title: 'task fixture',
	body: '- [ ] task',
	tags: [],
	created_at: '2026-01-02T00:00:00Z',
	updated_at: '2026-01-02T00:00:00Z'
};

const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const session = () => app.insert as InsertSession;
const block = () => {
	const s = app.insert;
	if (s?.on !== 'note' || !s.block) return undefined;
	const { line, lend, enter, apart, blank } = s.block;
	return { line, lend, enter, apart, blank };
};
const bounds = (line: number) => blockBounds(body(), { line, lend: line });

/** The event's target must be a real element, not `document`. */
function press(key: string, init: KeyboardEventInit = {}, target = 'div') {
	const el = document.createElement(target);
	el.addEventListener('keydown', handleKeydown);
	const e = new KeyboardEvent('keydown', { key, cancelable: true, ...init });
	el.dispatchEvent(e);
	return e;
}

beforeEach(() => {
	prefs.set('vim', 'off');
	notes.all = [NOTE, TASK];
	notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
	// With no server, a body save fails during a later test, and `Saves` logs the error there.
	saves.drain = () => Promise.resolve();
	if (app.mode !== 'reader') app.exitEditor(null);
	app.overlay = null;
	app.surface = null;
	app.grammar.clear();
	app.lastChange = null;
	app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
	app.focus = 0;
});

afterEach(() => {
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
});

describe('the modeless keymap', () => {
	it('answers no bare key', () => {
		for (const k of ['j', 'i', 'd', 'd', 'q', '`', 'o']) press(k);
		expect(pane().cur).toBe(0);
		expect(app.mode).toBe('reader');
		expect(body()).toBe(NOTE.body);
		expect(app.panes.length).toBe(1);
		expect(app.surface).toBeNull();
	});

	it('keeps the help, the palette and the settings chords', () => {
		press('?');
		expect(app.overlay).toBe('help');
		press('Escape');
		expect(app.overlay).toBeNull();
		press('k', { metaKey: true });
		expect(app.overlay).toBe('palette');
		app.overlay = null;
		press(',', { metaKey: true });
		expect(app.overlay).toBe('settings');
	});

	it('opens the palette and the settings from a block session, with its text kept', () => {
		app.editBlock(pane(), 0, 0);
		app.lendBuffer(pane(), () => NOTE.body.replace('intro', 'INTRO'));
		press('k', { metaKey: true });
		expect(app.overlay).toBe('palette');
		expect(app.mode).toBe('reader');
		expect(body()).toMatch(/^INTRO/);

		app.overlay = null;
		app.editBlock(pane(), 0, 0);
		app.lendBuffer(pane(), () => NOTE.body.replace('intro', 'Intro'));
		press(',', { metaKey: true });
		expect(app.overlay).toBe('settings');
		expect(app.mode).toBe('reader');
		expect(body()).toMatch(/^Intro/);
	});

	it('opens the palette from a query field that takes text, with the query kept', () => {
		app.panes = [{ type: 'query', q: '', cur: 0 }];
		const query = app.panes[0] as QueryPaneState;
		app.editQuery(query);
		app.lendBuffer(query, () => 'tag:t1');
		press('k', { metaKey: true }, 'input');
		expect(app.overlay).toBe('palette');
		expect(app.mode).toBe('reader');
		expect(query.q).toBe('tag:t1');
	});

	it.each([
		['k', 'palette'],
		['f', 'palette'],
		[',', 'settings']
	] as const)('off a Mac, Ctrl+%s opens the %s, also from a block session', (k, overlay) => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		press(k, { ctrlKey: true });
		expect(app.overlay).toBe(overlay);
		app.overlay = null;
		app.editBlock(pane(), 0, 0);
		app.lendBuffer(pane(), () => NOTE.body.replace('intro', 'INTRO'));
		press(k, { ctrlKey: true, altKey: true });
		expect(app.overlay).toBeNull();
		press(k, { ctrlKey: true });
		expect(app.overlay).toBe(overlay);
		expect(app.mode).toBe('reader');
		expect(body()).toMatch(/^INTRO/);
	});

	it('leaves the Ctrl keys that move the caret to a block session on a Mac', () => {
		Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		app.editBlock(pane(), 0, 0);
		for (const k of ['f', 'k', ',']) press(k, { ctrlKey: true });
		expect(app.overlay).toBeNull();
		expect(app.mode).toBe('insert');
	});

	it('leaves every other key to the block session, and a composing chord too', () => {
		app.editBlock(pane(), 0, 0);
		press('z', { metaKey: true });
		press('k', { metaKey: true, isComposing: true });
		for (const k of ['?', 'k', ',', 'Escape']) press(k);
		expect(app.overlay).toBeNull();
		expect(app.mode).toBe('insert');
	});

	it.each(['on', 'off'] as const)(
		'with Vim keys %s, opens both overlays from a field that is not a session',
		(vim) => {
			prefs.set('vim', vim);
			press('k', { metaKey: true }, 'input');
			expect(app.overlay).toBe('palette');
			app.overlay = null;
			press(',', { metaKey: true }, 'textarea');
			expect(app.overlay).toBe('settings');
			app.overlay = null;
			press('k', {}, 'input');
			expect(app.overlay).toBeNull();
		}
	);

	it('leaves both chords to the editor with Vim keys on', () => {
		prefs.set('vim', 'on');
		app.enterInsert('i');
		expect(app.mode).toBe('insert');
		press('k', { metaKey: true });
		press(',', { metaKey: true });
		expect(app.overlay).toBeNull();
		expect(app.mode).toBe('insert');
	});

	it('walks the undo tree with ⌘Z and ⌘⇧Z at rest', () => {
		app.editBlock(pane(), 0, 0);
		app.lendBuffer(pane(), () => NOTE.body.replace('intro', 'INTRO'));
		app.exitSessionOf(session(), NOTE.body.replace('intro', 'INTRO'));
		expect(body()).toMatch(/^INTRO/);
		press('z', { metaKey: true });
		expect(body()).toBe(NOTE.body);
		press('Z', { metaKey: true, shiftKey: true });
		expect(body()).toMatch(/^INTRO/);
	});

	it('lands on the nav without a keyboard surface, so the zero-pane state keeps its chords', () => {
		app.focusRail();
		expect(app.surface).toBeNull();
		press('?');
		expect(app.overlay).toBe('help');
		app.overlay = null;
		prefs.set('vim', 'on');
		app.focusRail();
		expect(app.surface).toBeInstanceOf(RailFocus);
	});
});

describe('a block session', () => {
	it('opens on the block with the folds it was clicked under', () => {
		pane().closed = [2];
		app.editBlock(pane(), 2, 14);
		expect(app.mode).toBe('insert');
		expect(session().caret).toBe(14);
		expect(block()).toEqual({ line: 2, lend: 2, enter: undefined });
		expect(app.insert?.on === 'note' && app.insert.block?.picture.closed).toEqual([2]);
	});

	it('commits the session already open on the pane', () => {
		app.editBlock(pane(), 0, 0);
		app.lendBuffer(pane(), () => NOTE.body.replace('intro', 'INTRO'));
		app.editBlock(pane(), 2, 14);
		expect(body()).toMatch(/^INTRO/);
		expect(block()?.line).toBe(2);
	});

	it('is only ended by its own exit; a stale one is ignored', () => {
		app.editBlock(pane(), 0, 0);
		const stale = session();
		app.editBlock(pane(), 2, 14);
		const live = session();
		app.exitSessionOf(stale, 'garbage');
		expect(app.mode).toBe('insert');
		expect(session()).toBe(live);
		expect(body()).toBe(NOTE.body);
		app.exitSessionOf(live, NOTE.body);
		expect(app.mode).toBe('reader');
	});

	it('follows the editor when its block grows', () => {
		app.editBlock(pane(), 0, 0);
		app.setBlockRange(session(), 0, 1);
		expect(block()).toMatchObject({ line: 0, lend: 1 });
	});
});

describe('intents', () => {
	it('Enter splits an item and opens the new sibling', () => {
		app.editBlock(pane(), 4, bounds(4).to);
		app.blockIntent(session(), { kind: 'enter', at: 1 }, body());
		expect(body().split('\n').slice(4, 6)).toEqual(['- b', '- ']);
		expect(block()?.line).toBe(5);
		expect(session().caret).toBe(lineStart(body(), 5) + 2);
	});

	it('Enter on a ticked todo opens an empty box, the caret past it', () => {
		notes.all = [{ ...NOTE, body: '- [x] done' }];
		app.editBlock(pane(), 0, bounds(0).to);
		app.blockIntent(session(), { kind: 'enter', at: 8 }, body());
		expect(body()).toBe('- [x] done\n- [ ] ');
		expect(block()?.line).toBe(1);
		expect(session().caret).toBe(lineStart(body(), 1) + 6);
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(body()).toBe('- [x] done');
		expect(block()).toMatchObject({ line: 2, apart: true });
	});

	it('Enter on an open parent opens a first child and keeps the parent open', () => {
		app.editBlock(pane(), 2, bounds(2).to);
		app.blockIntent(session(), { kind: 'enter', at: 1 }, body());
		expect(body().split('\n').slice(2, 5)).toEqual(['- a', '  - ', '  - a1']);
		expect(block()?.line).toBe(3);
		expect(pane().closed).not.toContain(2);
	});

	it('Enter mid-text on a closed parent opens below its subtree and keeps the parent closed', () => {
		pane().closed = [2];
		app.editBlock(pane(), 2, bounds(2).from);
		app.blockIntent(session(), { kind: 'enter', at: 0 }, body());
		expect(body().split('\n').slice(2, 6)).toEqual(['- ', '  - a1', '- a', '- b']);
		expect(block()?.line).toBe(4);
		expect(pane().closed).toEqual([2]);
	});

	it('Enter on a closed parent keeps a shut fold nested under it', () => {
		notes.all = [{ ...NOTE, body: '- ab\n  - a1\n    - a1x\n- c' }];
		pane().closed = [0, 1];
		app.editBlock(pane(), 0, bounds(0).from);
		app.blockIntent(session(), { kind: 'enter', at: 1 }, body());
		expect(body()).toBe('- a\n  - a1\n    - a1x\n- b\n- c');
		expect(pane().closed).toEqual([0, 1]);
	});

	it('Enter renumbers an ordered run past the new item', () => {
		app.editBlock(pane(), 6, bounds(6).to);
		app.blockIntent(session(), { kind: 'enter', at: 3 }, body());
		expect(body().split('\n').slice(6)).toEqual(['1. one', '2. ', '3. two', '4. three']);
		expect(block()?.line).toBe(7);
	});

	it('Enter in a paragraph splits it and opens the new paragraph, and ⌘Z joins it again', () => {
		app.editBlock(pane(), 0, 5);
		app.blockIntent(session(), { kind: 'enter', at: 5 }, body());
		expect(body()).toBe(NOTE.body.replace('intro para', 'intro\n\npara'));
		expect(block()).toMatchObject({ line: 2, lend: 2 });
		expect(session().caret).toBe(lineStart(body(), 2));
		app.blockIntent(session(), { kind: 'history', dir: 'undo', at: 0 }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()?.line).toBe(0);
		expect(session().caret).toBe(5);
	});

	it('Enter in a heading leaves the heading and opens a paragraph', () => {
		notes.all = [{ ...NOTE, body: '# one two\ntail' }, TASK];
		app.editBlock(pane(), 0, 5);
		app.blockIntent(session(), { kind: 'enter', at: 5 }, body());
		expect(body()).toBe('# one\n\ntwo\n\ntail');
		expect(block()).toMatchObject({ line: 2, lend: 2 });
	});

	it('Enter at the start of a paragraph opens a blank block above it and keeps the body', () => {
		app.editBlock(pane(), 0, 0);
		app.blockIntent(session(), { kind: 'enter', at: 0 }, body());
		expect(block()).toMatchObject({ line: 0, apart: true, blank: true });
		expect(body()).toBe(NOTE.body);
	});

	it('Enter at the end of a paragraph opens a new block below it, writing nothing', () => {
		app.editBlock(pane(), 0, 10);
		app.blockIntent(session(), { kind: 'enter', at: 10 }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()).toEqual({ line: 2, lend: 2, apart: true, blank: true });
		expect(session().caret).toBe(10);
		const s = session();
		app.blockIntent(s, { kind: 'enter', at: 0 }, body());
		expect(session()).toBe(s);
		app.exitEditor(body());
		expect(body()).toBe(NOTE.body);
	});

	it('Enter at the end of the last block opens a new block at the end', () => {
		notes.all = [{ ...NOTE, body: 'one\n\ntwo\n' }, TASK];
		app.editBlock(pane(), 2, 8);
		app.blockIntent(session(), { kind: 'enter', at: 3 }, body());
		expect(body()).toBe('one\n\ntwo\n');
		expect(block()).toMatchObject({ line: 4, apart: true });
		expect(session().caret).toBe(9);
	});

	it('a new block inside the note leaves to the blocks around it, writing nothing', () => {
		const open = () => {
			app.editBlock(pane(), 0, 10);
			app.blockIntent(session(), { kind: 'enter', at: 10 }, body());
		};
		open();
		app.blockIntent(session(), { kind: 'leave', dir: 'up', x: 5 }, body());
		expect(block()).toMatchObject({ line: 0, enter: { x: 5, edge: 'bottom' } });
		open();
		app.blockIntent(session(), { kind: 'leave', dir: 'down', x: 5 }, body());
		expect(block()).toMatchObject({ line: 2, enter: { x: 5, edge: 'top' } });
		expect(block()?.apart).toBeUndefined();
		open();
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(block()).toMatchObject({ line: 0, lend: 0 });
		expect(session().caret).toBe(bounds(0).to);
		expect(body()).toBe(NOTE.body);
	});

	it('a new block between a heading and the line below it leaves to each', () => {
		notes.all = [{ ...NOTE, body: '# head\ntext' }, TASK];
		app.editBlock(pane(), 0, 6);
		app.blockIntent(session(), { kind: 'enter', at: 6 }, body());
		expect(block()).toMatchObject({ line: 2, apart: true });
		app.blockIntent(session(), { kind: 'leave', dir: 'down', x: 0 }, body());
		expect(block()).toMatchObject({ line: 1, lend: 1 });
		app.blockIntent(session(), { kind: 'enter', at: 0 }, body());
		app.editBlock(pane(), 0, 6);
		app.blockIntent(session(), { kind: 'enter', at: 6 }, body());
		app.blockIntent(session(), { kind: 'leave', dir: 'up', x: 0 }, body());
		expect(block()).toMatchObject({ line: 0, lend: 0 });
		expect(body()).toBe('# head\ntext');
	});

	it('typing in a new block inside the note is one undo step with its blank lines', () => {
		app.editBlock(pane(), 0, 10);
		app.blockIntent(session(), { kind: 'enter', at: 10 }, body());
		const typed = NOTE.body.replace('intro para', 'intro para\n\nnew');
		app.exitEditor(typed);
		expect(body()).toBe(typed);
		app.undoAtCursor();
		expect(body()).toBe(NOTE.body);
	});

	it('a block kind in a new block inside the note writes its line apart', () => {
		app.editBlock(pane(), 0, 10);
		app.blockIntent(session(), { kind: 'enter', at: 10 }, body());
		app.blockIntent(session(), { kind: 'block', to: 'h2', at: 0 }, body());
		expect(body()).toBe(NOTE.body.replace('intro para', 'intro para\n\n## '));
		expect(block()).toEqual({ line: 2, lend: 2 });
		expect(session().caret).toBe(lineStart(body(), 2) + 3);
	});

	for (const kind of ['enter', 'backspace'] as const) {
		const key = (): BlockIntent => (kind === 'enter' ? { kind, at: 0 } : { kind });

		it(`${kind} on an empty item at the end of a list opens a paragraph below the list`, () => {
			app.editBlock(pane(), 8, bounds(8).to);
			app.blockIntent(session(), { kind: 'enter', at: 5 }, body());
			expect(body()).toBe(NOTE.body + '\n4. ');
			app.blockIntent(session(), key(), body());
			expect(body()).toBe(NOTE.body);
			expect(block()).toMatchObject({ line: 10, apart: true });
			expect(session().caret).toBe(body().length);
			app.exitEditor(body());
			app.undoAtCursor();
			expect(body()).toBe(NOTE.body + '\n4. ');
		});

		it(`${kind} on an empty item inside a list opens a paragraph between the items`, () => {
			notes.all = [{ ...NOTE, body: 'intro\n\n- a\n  - a1\n- \n- b' }];
			app.editBlock(pane(), 4, bounds(4).to);
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('intro\n\n- a\n  - a1\n- b');
			expect(block()).toMatchObject({ line: 5, apart: true });
			expect(session().caret).toBe(lineStart(body(), 4) - 1);
		});

		it(`${kind} on an empty nested item moves it one level out`, () => {
			notes.all = [{ ...NOTE, body: '- a\n  - a1\n  - \n- b' }];
			app.editBlock(pane(), 2, bounds(2).to);
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('- a\n  - a1\n- \n- b');
			expect(block()).toEqual({ line: 2, lend: 2 });
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('- a\n  - a1\n- b');
			expect(block()).toMatchObject({ line: 3, apart: true });
		});

		it(`${kind} on an empty nested item above a sibling removes it and doesn't move a sibling`, () => {
			notes.all = [{ ...NOTE, body: '- a\n  - \n  - a1' }];
			app.editBlock(pane(), 1, bounds(1).to);
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('- a\n  - a1');
			expect(block()?.line).toBe(0);
			expect(session().caret).toBe(3);
		});

		it(`${kind} on an empty nested item that tabs indent removes it`, () => {
			notes.all = [{ ...NOTE, body: '- a\n\t\t- ' }];
			app.editBlock(pane(), 1, bounds(1).to);
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('- a');
			expect(block()?.line).toBe(0);
		});

		it(`${kind} below another empty item keeps that item's marker whole`, () => {
			notes.all = [{ ...NOTE, body: '- a\n- \n- \n- b' }];
			app.editBlock(pane(), 2, bounds(2).to);
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('- a\n- \n- b');
			expect(session().caret).toBe(6);
		});

		it(`${kind} on an empty item with no block above opens the block below`, () => {
			notes.all = [{ ...NOTE, body: '- \n- b\n\npara' }];
			app.editBlock(pane(), 0, bounds(0).to);
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('- b\n\npara');
			expect(block()).toEqual({ line: 0, lend: 0 });
			expect(session().caret).toBe(2);
		});

		it(`${kind} on the empty item that is the whole note leaves a blank note open`, () => {
			notes.all = [{ ...NOTE, body: '- ' }];
			app.editBlock(pane(), 0, bounds(0).to);
			app.blockIntent(session(), key(), body());
			expect(body()).toBe('');
			expect(block()?.line).toBe(0);
		});
	}

	it('Enter on an empty item with children keeps them: a first child, or a sibling below a shut fold', () => {
		for (const [closed, after, at] of [
			[[], '- a\n- \n  - \n  - b', 2],
			[[1], '- a\n- \n  - b\n- ', 3]
		] as const) {
			notes.all = [{ ...NOTE, body: '- a\n- \n  - b' }];
			pane().closed = [...closed];
			app.editBlock(pane(), 1, bounds(1).to);
			app.blockIntent(session(), { kind: 'enter', at: 0 }, body());
			expect(body()).toBe(after);
			expect(block()?.line).toBe(at);
			app.exitEditor(null);
		}
	});

	it('Backspace on an empty item with children removes it and opens the item above', () => {
		notes.all = [{ ...NOTE, body: '- a\n- \n  - b' }];
		app.editBlock(pane(), 1, bounds(1).to);
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(body()).toBe('- a\n- b');
		expect(block()?.line).toBe(0);
	});

	it('Backspace in the paragraph an empty item left opens the item above at its end', () => {
		app.editBlock(pane(), 4, bounds(4).to);
		app.blockIntent(session(), { kind: 'enter', at: 1 }, body());
		app.blockIntent(session(), { kind: 'backspace' }, body());
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()?.line).toBe(4);
		expect(session().caret).toBe(bounds(4).to);
	});

	it('Backspace at the start of a top-level item makes it a paragraph', () => {
		app.editBlock(pane(), 7, bounds(7).from + 3);
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(body().split('\n').slice(6)).toEqual(['1. one', '', 'two', '', '3. three']);
		expect(block()?.line).toBe(8);
		expect(session().caret).toBe(lineStart(body(), 8));
	});

	it('Backspace at the start of a closed item makes it a paragraph and opens its children', () => {
		notes.all = [{ ...NOTE, body: '- a\n- b\n  - b1' }];
		pane().closed = [1];
		app.editBlock(pane(), 1, bounds(1).from);
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(body()).toBe('- a\n\nb\n\n  - b1');
		expect(pane().closed).toEqual([]);
	});

	it('Backspace at the start of an indented item dedents it', () => {
		app.editBlock(pane(), 3, bounds(3).from + 4);
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(body().split('\n')[3]).toBe('- a1');
		expect(block()?.line).toBe(3);
		expect(session().caret).toBe(lineStart(body(), 3) + 2);
	});

	it("Backspace at the note's first block keeps the session and the body", () => {
		app.editBlock(pane(), 0, 0);
		const s = session();
		app.blockIntent(s, { kind: 'backspace' }, body());
		expect(session()).toBe(s);
		expect(body()).toBe(NOTE.body);
	});

	it('a block kind rewrites the block and reopens it, carrying the caret', () => {
		app.editBlock(pane(), 0, 3);
		app.blockIntent(session(), { kind: 'block', to: 'h2', at: 3 }, body());
		expect(body().split('\n')[0]).toBe('## intro para');
		expect(block()?.line).toBe(0);
		expect(session().caret).toBe(6);
		app.blockIntent(session(), { kind: 'block', to: 'h2', at: 6 }, body());
		expect(body()).toBe(NOTE.body);
		expect(session().caret).toBe(3);
	});

	it('⌘Z at rest undoes each kind change, as it does a split', () => {
		app.editBlock(pane(), 0, 3);
		app.blockIntent(session(), { kind: 'block', to: 'h2', at: 3 }, body());
		app.blockIntent(session(), { kind: 'block', to: 'h1', at: 6 }, body());
		expect(body().split('\n')[0]).toBe('# intro para');
		app.exitEditor(body());
		app.undoAtCursor();
		expect(body().split('\n')[0]).toBe('## intro para');
		app.undoAtCursor();
		expect(body()).toBe(NOTE.body);
		app.redoAtCursor();
		expect(body().split('\n')[0]).toBe('## intro para');
	});

	it('⌘Z in the editor goes on past its session into the kind change', () => {
		app.editBlock(pane(), 0, 3);
		app.blockIntent(session(), { kind: 'block', to: 'h2', at: 3 }, body());
		app.blockIntent(session(), { kind: 'history', dir: 'undo', at: 0 }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()?.line).toBe(0);
		expect(session().caret).toBe(3);
		app.blockIntent(session(), { kind: 'history', dir: 'redo', at: 0 }, body());
		expect(body().split('\n')[0]).toBe('## intro para');
		expect(session().caret).toBe(6);
	});

	it('⌘Z in the editor undoes a split, the caret back on the split point', () => {
		app.editBlock(pane(), 4, bounds(4).to);
		app.blockIntent(session(), { kind: 'enter', at: 1 }, body());
		app.blockIntent(session(), { kind: 'history', dir: 'undo', at: 0 }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()?.line).toBe(4);
		expect(session().caret).toBe(bounds(4).to);
		app.blockIntent(session(), { kind: 'history', dir: 'redo', at: 0 }, body());
		expect(body().split('\n').slice(4, 6)).toEqual(['- b', '- ']);
		expect(block()?.line).toBe(5);
		expect(session().caret).toBe(lineStart(body(), 5) + 2);
	});

	it('⌘Z in a new block at the end walks the note too', () => {
		app.editBlock(pane(), 0, 3);
		app.blockIntent(session(), { kind: 'block', to: 'h2', at: 3 }, body());
		app.appendBlock(pane());
		app.blockIntent(session(), { kind: 'history', dir: 'undo', at: 0 }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()?.line).toBe(0);
	});

	it('⌘Z in the editor reopens the block an earlier session typed in', () => {
		app.editBlock(pane(), 0, 10);
		app.exitEditor(body().replace('intro para', 'intro paraXYZ'));
		app.editBlock(pane(), 4, bounds(4).to);
		app.blockIntent(session(), { kind: 'history', dir: 'undo', at: 0 }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()?.line).toBe(0);
		expect(session().caret).toBe(10);
	});

	it('⌘Z or ⌘⇧Z in the editor with nothing to walk keeps the session', () => {
		notes.all = [{ ...NOTE, id: 'fresh', body: 'one\n\ntwo' }];
		app.panes = [{ type: 'note', id: 'fresh', cur: 0, closed: [] }];
		app.editBlock(pane(), 2, 9);
		const s = session();
		app.blockIntent(s, { kind: 'history', dir: 'undo', at: 0 }, 'one\n\ntwo');
		app.blockIntent(s, { kind: 'history', dir: 'redo', at: 0 }, 'one\n\ntwo');
		expect(session()).toBe(s);
	});

	it('a kind that would leave an empty last item a paragraph opens a new block at the end', () => {
		notes.all = [{ ...NOTE, body: '- a\n- b\n- ' }, TASK];
		app.editBlock(pane(), 2, bounds(2).to);
		app.blockIntent(session(), { kind: 'block', to: 'ul', at: 0 }, body());
		expect(body()).toBe('- a\n- b');
		expect(block()).toMatchObject({ line: 3, apart: true });
		app.exitEditor(body());
		app.undoAtCursor();
		expect(body()).toBe('- a\n- b\n- ');
	});

	it('an empty item with any line below it keeps its kind, a shut child too', () => {
		for (const [start, closed] of [
			['- a\n- \n- b', []],
			['- a\n- \n  - b', [1]]
		] as const) {
			notes.all = [{ ...NOTE, body: start }, TASK];
			pane().closed = [...closed];
			app.editBlock(pane(), 1, bounds(1).to);
			const s = session();
			app.blockIntent(s, { kind: 'block', to: 'ul', at: 0 }, body());
			expect(session()).toBe(s);
			expect(body()).toBe(start);
			app.exitEditor(null);
		}
	});

	it('a new block at the end goes back to the block above, writing nothing', () => {
		const last = { line: 8, lend: 8 };
		app.appendBlock(pane());
		app.blockIntent(session(), { kind: 'backspace' }, body());
		expect(block()).toMatchObject(last);
		expect(session().caret).toBe(bounds(8).to);
		app.appendBlock(pane());
		app.blockIntent(session(), { kind: 'leave', dir: 'up', x: 5 }, body());
		expect(block()).toMatchObject({ ...last, enter: { x: 5, edge: 'bottom' } });
		app.appendBlock(pane());
		const s = session();
		app.blockIntent(s, { kind: 'leave', dir: 'down', x: 5 }, body());
		expect(session()).toBe(s);
		expect(body()).toBe(NOTE.body);
	});

	it('a block kind in a new block at the end writes its line, and ⌘Z goes back to the new block', () => {
		app.appendBlock(pane());
		app.blockIntent(session(), { kind: 'block', to: 'ul', at: 0 }, body());
		expect(body()).toBe(`${NOTE.body}\n\n- `);
		expect(block()).toEqual({ line: 10, lend: 10 });
		expect(session().caret).toBe(body().length);
		app.blockIntent(session(), { kind: 'history', dir: 'undo', at: 0 }, body());
		expect(body()).toBe(NOTE.body);
		expect(block()).toMatchObject({ line: 10, apart: true });
	});

	it('a block kind in a new block under an open fence keeps the session and the body', () => {
		notes.all = [{ ...NOTE, body: '```\ncode' }, TASK];
		app.appendBlock(pane());
		const s = session();
		app.blockIntent(s, { kind: 'block', to: 'ul', at: 0 }, body());
		expect(session()).toBe(s);
		expect(body()).toBe('```\ncode');
	});

	it('a kind that empties the note opens its one block', () => {
		notes.all = [{ ...NOTE, body: '- ' }, TASK];
		app.editBlock(pane(), 0, 2);
		app.blockIntent(session(), { kind: 'block', to: 'ul', at: 0 }, body());
		expect(body()).toBe('');
		expect(block()).toEqual({ line: 0, lend: 0 });
	});

	it('a list item becomes a to-do, its marker still hidden', () => {
		app.editBlock(pane(), 2, bounds(2).to);
		app.blockIntent(session(), { kind: 'block', to: 'todo', at: 1 }, body());
		expect(body().split('\n')[2]).toBe('- [ ] a');
		expect(session().caret).toBe(lineStart(body(), 2) + 2 + 5);
	});

	it('a block no kind button can make keeps the session', () => {
		notes.all = [{ ...NOTE, body: '```\ncode\n```' }, TASK];
		app.editBlock(pane(), 0, 4);
		const s = session();
		app.blockIntent(s, { kind: 'block', to: 'h1', at: 0 }, body());
		expect(session()).toBe(s);
		expect(body()).toBe('```\ncode\n```');
	});

	it('Tab nests an item under the one above, carrying the caret', () => {
		app.editBlock(pane(), 4, bounds(4).to);
		app.blockIntent(session(), { kind: 'shift', dir: 1, at: 1 }, body());
		expect(body().split('\n')[4]).toBe('  - b');
		expect(block()?.line).toBe(4);
		expect(session().caret).toBe(lineStart(body(), 4) + 4 + 1);
	});

	it('a refused Tab keeps the session it was pressed in', () => {
		app.editBlock(pane(), 2, bounds(2).to);
		const s = session();
		app.blockIntent(s, { kind: 'shift', dir: 1, at: 1 }, body());
		expect(session()).toBe(s);
		expect(body()).toBe(NOTE.body);
	});

	it('the arrows move the session into the neighboring block, at the edge they left by', () => {
		app.editBlock(pane(), 2, 14);
		app.blockIntent(session(), { kind: 'leave', dir: 'up', x: 10 }, body());
		expect(block()).toMatchObject({ line: 0, enter: { x: 10, edge: 'bottom' } });
		expect(session().caret).toBe(bounds(0).to);
		app.blockIntent(session(), { kind: 'leave', dir: 'down', x: 3 }, body());
		expect(block()).toMatchObject({ line: 2, enter: { x: 3, edge: 'top' } });
		app.blockIntent(session(), { kind: 'leave', dir: 'left', x: 0 }, body());
		expect(block()?.line).toBe(0);
		expect(block()?.enter).toBeUndefined();
		expect(session().caret).toBe(bounds(0).to);
		app.blockIntent(session(), { kind: 'leave', dir: 'right', x: 0 }, body());
		expect(block()?.line).toBe(2);
		expect(session().caret).toBe(bounds(2).from + 2);
	});

	it('the arrows stop at the first and last block', () => {
		app.editBlock(pane(), 0, 0);
		const s = session();
		app.blockIntent(s, { kind: 'leave', dir: 'up', x: 0 }, body());
		expect(session()).toBe(s);
		app.blockIntent(s, { kind: 'leave', dir: 'left', x: 0 }, body());
		expect(session()).toBe(s);
	});
});

describe('the mouse twins', () => {
	it('a task box toggles, and the toggle is undoable', () => {
		app.panes = [{ type: 'note', id: 'n2', cur: 0, closed: [] }];
		app.toggleCheckboxAt(pane(), 0);
		expect(notes.byId('n2')!.body).toBe('- [x] task');
		press('z', { metaKey: true });
		expect(notes.byId('n2')!.body).toBe('- [ ] task');
	});

	it('a chip opened while a block is open commits the block first', () => {
		app.editBlock(pane(), 0, 0);
		app.lendBuffer(pane(), () => NOTE.body.replace('intro', 'INTRO'));
		app.editTagChip(pane(), 0);
		expect(app.mode).toBe('reader');
		expect(body()).toMatch(/^INTRO/);
		expect(app.tagRow?.edit).toEqual({ at: 0, adding: false, tag: 't1' });
	});

	it('a chip opens for editing, and its commit closes the row', () => {
		app.editTagChip(pane(), 0);
		expect(app.tagRow?.edit).toEqual({ at: 0, adding: false, tag: 't1' });
		app.tagRow!.commitInput('t1');
		expect(app.tagRow).toBeNull();
	});

	it('× closes the pane it is on, focused or not', () => {
		app.panes.push({ type: 'query', q: '', cur: 0 });
		app.closePaneOf(app.panes[1]!);
		expect(app.panes.length).toBe(1);
		expect(pane().id).toBe('n1');
	});
});
