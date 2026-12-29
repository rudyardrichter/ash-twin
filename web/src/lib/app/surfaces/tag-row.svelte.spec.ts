import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NotePane from '$lib/components/NotePane.svelte';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import { handleKeydown } from '../keys';
import { prefs } from '../prefs.svelte';
import { app, type NotePaneState } from '../state.svelte';

// the row's keys are vim bindings, and vim defaults to off
prefs.set('vim', 'on');

// a mounted pane opens a WebSocket for its note; there is no server here
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} })
}));

const NOTE: Note = {
	id: 'n1',
	title: 'tag row fixture',
	body: 'body text',
	tags: ['alpha', 'beta'],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

/** The target must be an element. */
function press(key: string, init: KeyboardEventInit = {}) {
	const el = document.createElement('div');
	el.addEventListener('keydown', handleKeydown);
	el.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, ...init }));
}

const open = () => app.tagRow !== null;

// Escape closes through its own branch, Ctrl-C through the unbound-key fallthrough.
describe('tag row: the exit chord', () => {
	beforeEach(() => {
		notes.all = [NOTE];
		app.mode = 'reader';
		app.overlay = null;
		app.grammar.clear();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.focus = 0;
		app.surface = null;
		app.enterTagRow();
	});

	it('opens on t', () => {
		expect(open()).toBe(true);
	});

	it('closes on Escape', () => {
		press('Escape');
		expect(open()).toBe(false);
	});

	it('closes on Ctrl-C', () => {
		press('c', { ctrlKey: true });
		expect(open()).toBe(false);
	});

	it('closes on t, the key that opened it', () => {
		press('t');
		expect(open()).toBe(false);
	});

	it('stays open on a named key it does not bind', () => {
		press('F5');
		expect(open()).toBe(true);
	});

	it('takes ⌘Z and ⌘⇧Z as u and ^R, so the body is never undone under it', () => {
		const row = app.tagRow!;
		const undo = vi.spyOn(row, 'undo');
		const redo = vi.spyOn(row, 'redo');
		const body = vi.spyOn(app, 'undoAtCursor');
		press('z', { metaKey: true });
		press('Z', { metaKey: true, shiftKey: true });
		body.mockRestore();
		expect([undo.mock.calls.length, redo.mock.calls.length]).toEqual([1, 1]);
		expect(body).not.toHaveBeenCalled();
		expect(open()).toBe(true);
	});
});

describe('tag row: after a commit', () => {
	beforeEach(() => {
		notes.all = [NOTE];
		app.mode = 'reader';
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.focus = 0;
		app.surface = null;
	});

	it('a row t opened stays open to walk on', () => {
		app.enterTagRow();
		app.tagRow!.openInput('A');
		app.tagRow!.commitInput('');
		expect(open()).toBe(true);
	});

	it('a row the ghost + opened closes', () => {
		app.editTagChip(app.panes[0] as NotePaneState, NOTE.tags.length);
		expect(app.tagRow?.edit).toEqual({ at: 2, adding: true });
		app.tagRow!.commitInput('');
		expect(open()).toBe(false);
	});
});

describe('tag row: a chip stored outside the charset', () => {
	beforeEach(() => {
		notes.all = [{ ...NOTE, tags: ['reading log', 'beta'] }];
		app.mode = 'reader';
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		app.focus = 0;
		app.surface = null;
		app.enterTagRow();
		app.tagRow!.openInput('i');
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('keeps its spelling through a commit that changes nothing, as a reflexive Esc is', () => {
		const write = vi.spyOn(saves, 'setTags').mockImplementation(() => {});
		app.tagRow!.commitInput('reading log');
		expect(write).not.toHaveBeenCalled();
	});

	it('takes the charset when its text changes', () => {
		const write = vi.spyOn(saves, 'setTags').mockImplementation(() => {});
		app.tagRow!.commitInput('reading log!');
		expect(write).toHaveBeenCalledWith('n1', ['reading-log', 'beta']);
	});
});

describe('tag row: the chip input owns the keyboard from the key that opens it', () => {
	let host: HTMLElement;
	let comp: object;

	beforeEach(() => {
		notes.all = [NOTE];
		app.mode = 'reader';
		app.overlay = null;
		app.grammar.clear();
		app.panes = [{ type: 'note', id: 'n1', cur: 0, closed: [] }];
		// the state proxy, not the plain object assigned above
		const pane = app.panes[0] as NotePaneState;
		app.focus = 0;
		app.surface = null;
		host = document.createElement('div');
		document.body.append(host);
		comp = mount(NotePane, { target: host, props: { pane, width: 600 } });
		flushSync();
	});

	afterEach(() => {
		void unmount(comp);
		host.remove();
		app.surface = null;
	});

	it('a focuses the input before the next key can arrive', () => {
		press('t');
		press('a');
		const input = host.querySelector<HTMLInputElement>('input.tagin');
		expect(input).not.toBeNull();
		expect(document.activeElement).toBe(input);
		expect(app.tagRow?.edit).toEqual({ at: 1, adding: true });
		// a key typed into the input must not reach the row, where t would close it
		document.addEventListener('keydown', handleKeydown, { capture: true });
		try {
			input!.dispatchEvent(
				new KeyboardEvent('keydown', { key: 't', bubbles: true, cancelable: true })
			);
		} finally {
			document.removeEventListener('keydown', handleKeydown, { capture: true });
		}
		expect(app.tagRow?.edit).toEqual({ at: 1, adding: true });
	});

	it('drops what no tag can carry as it is typed, and the caret stays put', async () => {
		press('t');
		press('a');
		const input = host.querySelector<HTMLInputElement>('input.tagin')!;
		input.value = 'ab/c';
		input.setSelectionRange(3, 3);
		input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '/' }));
		await tick();
		expect(input.value).toBe('abc');
		expect(input.selectionStart).toBe(2);
		const write = vi.spyOn(saves, 'setTags').mockImplementation(() => {});
		app.tagRow!.close();
		expect(write).toHaveBeenCalledWith('n1', ['alpha', 'abc', 'beta']);
		write.mockRestore();
	});
});
