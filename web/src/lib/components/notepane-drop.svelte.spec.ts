import { EditorView } from '@codemirror/view';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadBlockEditor, loadParaEditor } from '$lib/app/editor-chunk';
import { notice } from '$lib/app/notice.svelte';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { itemBytes, VECTORS, wipeImages } from '$lib/blobs/blob-testing';
import { readItem } from '$lib/blobs/images-db';
import { drain } from '$lib/blobs/upload';
import { listed, unlist } from '$lib/notes/listed';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import Page from '../../routes/+page.svelte';

import NotePane from './NotePane.svelte';

vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	replaceState: (url: string) => history.replaceState(history.state, '', url)
}));
vi.mock('$lib/app/editor-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/app/editor-chunk')>()),
	warmEditor: () => {}
}));
vi.mock('$lib/notes/undelivered', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/undelivered')>()),
	holdUndelivered: vi.fn(async () => {}),
	holdUnsynced: () => () => {}
}));
// A mounted pane opens a socket for its note, and there is no server here.
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	warmDocs: () => {}
}));

const img = VECTORS[0]!;
const other = VECTORS[1]!;
const ref = (v: typeof img) => `![](${v.name})`;
const PARA = 'Tide pools fill twice a day.';

const NOTE: Note = {
	id: 'n1',
	title: 'drop fixture',
	body: `${PARA}\n\nSecond paragraph.\n\nThird paragraph.`,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
const pane = () => app.panes[0] as NotePaneState;
const body = () => notes.byId('n1')!.body;
const bodyEl = () => host.querySelector<HTMLElement>('.body')!;
const stopEl = (i: number) => host.querySelector<HTMLElement>(`[data-stop="${i}"]`)!;

function asFile(v: typeof img, name = 'x'): File {
	return new File([v.bytes], name, { type: v.type });
}

function transfer(files: File[], text = ''): DataTransfer {
	const data = new DataTransfer();
	// Outside a real drag the browser reads `none` whatever a handler set.
	Object.defineProperty(data, 'dropEffect', { value: 'copy', writable: true });
	if (text) data.setData('text/plain', text);
	for (const f of files) data.items.add(f);
	return data;
}

function drag(type: 'dragover' | 'drop', el: Element, data: DataTransfer, y?: number): boolean {
	const r = el.getBoundingClientRect();
	const event = new DragEvent(type, {
		dataTransfer: data,
		bubbles: true,
		cancelable: true,
		clientX: r.left + r.width / 2,
		clientY: y ?? r.top + r.height / 2
	});
	el.dispatchEvent(event);
	return event.defaultPrevented;
}

function open(note: Note) {
	if (comp) void unmount(comp);
	host.style.width = '700px';
	notes.all = [note];
	app.panes = [{ type: 'note', id: note.id, cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
	flushSync();
}

async function settled() {
	flushSync();
	await Promise.all([loadBlockEditor(), loadParaEditor()]);
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

const shows = (text: string) => vi.waitFor(() => expect(body()).toContain(text));

beforeEach(async () => {
	await wipeImages();
	notice.flash('');
	notice.text = null;
	vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
	host = document.createElement('div');
	document.body.append(host);
});

afterEach(async () => {
	if (app.mode !== 'reader') app.exitEditor(null);
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
	unlist('n1');
	await drain();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('a file dragged over the desktop page', () => {
	beforeEach(async () => {
		localStorage.removeItem('ashtwin-view');
		sessionStorage.removeItem('ashtwin-view');
		app.restored = false;
		vi.spyOn(notes, 'load').mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.loaded = true;
		});
		comp = mount(Page, { target: host });
		await vi.waitFor(() => expect(app.restored).toBe(true));
		await tick();
		flushSync();
	});

	it('never opens the file in place of the app', () => {
		const files = transfer([asFile(img)]);
		expect(drag('dragover', host, files)).toBe(true);
		expect(files.dropEffect).toBe('none');
		expect(drag('drop', host, transfer([asFile(img)]))).toBe(true);
	});

	it('leaves a drag of text alone', () => {
		expect(drag('dragover', host, transfer([], 'tide'))).toBe(false);
		expect(drag('drop', host, transfer([], 'tide'))).toBe(false);
	});
});

describe('an image dropped on a note pane', () => {
	beforeEach(() => {
		prefs.set('vim', 'off');
		prefs.set('justify', 'off');
		notes.update = async (_id, patch) => ({ ...NOTE, ...patch });
		saves.drain = () => Promise.resolve();
		if (app.mode !== 'reader') app.exitEditor(null);
		app.overlay = null;
		app.surface = null;
		open(NOTE);
	});

	it('with no editor open, goes in as a new block after the block, and one undo takes it out', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);

		expect(drag('drop', stopEl(0), transfer([asFile(img)]))).toBe(true);

		await shows(img.name);
		expect(body()).toBe(`${PARA}\n\n${ref(img)}\n\nSecond paragraph.\n\nThird paragraph.`);
		expect(await itemBytes(img.name)).toEqual(img.bytes);
		app.undoAtCursor();
		expect(body()).toBe(NOTE.body);
	});

	it('puts each of several images after the one before, one undo step each', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);

		drag('drop', stopEl(1), transfer([asFile(img), asFile(other)]));

		await shows(other.name);
		expect(body()).toBe(
			`${PARA}\n\nSecond paragraph.\n\n${ref(img)}\n\n${ref(other)}\n\nThird paragraph.`
		);
		app.undoAtCursor();
		expect(body()).toBe(`${PARA}\n\nSecond paragraph.\n\n${ref(img)}\n\nThird paragraph.`);
	});

	it('below the last block, goes in at the end of the note', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);
		const last = stopEl(2).getBoundingClientRect().bottom;

		drag('drop', bodyEl(), transfer([asFile(img)]), last + 4);

		await shows(img.name);
		expect(body()).toBe(`${NOTE.body}\n\n${ref(img)}`);
	});

	it('goes in at the caret of an open block editor', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);
		app.editBlock(pane(), 0, 4);
		await settled();
		const content = host.querySelector<HTMLElement>('.blk .cm-content')!;

		expect(drag('drop', content, transfer([asFile(img)]))).toBe(true);

		await vi.waitFor(() => expect(app.insert?.buffer?.()).toContain(img.name));
		expect(EditorView.findFromDOM(host)!.state.doc.toString()).toBe(
			`Tide\n${ref(img)}\n pools fill twice a day.\n\nSecond paragraph.\n\nThird paragraph.`
		);
		expect(app.insert).not.toBeNull();
	});

	it('leaves a text file dropped on an open block editor to the editor', async () => {
		app.editBlock(pane(), 0, 4);
		await settled();
		const content = host.querySelector<HTMLElement>('.blk .cm-content')!;
		const txt = new File(['kelp'], 'kelp.txt', { type: 'text/plain' });

		expect(drag('drop', content, transfer([txt]))).toBe(true);

		await vi.waitFor(() => expect(app.insert?.buffer?.()).toContain('kelp'));
		expect(notice.text).toBeNull();
	});

	it('goes in at the caret of an open paragraph editor', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);
		prefs.set('justify', 'kp');
		open(NOTE);
		app.editBlock(pane(), 0, 4);
		await settled();
		const blk = host.querySelector<HTMLElement>('.body > .blk')!;
		expect(blk.isContentEditable).toBe(true);

		expect(drag('drop', blk, transfer([asFile(img)]))).toBe(true);

		await vi.waitFor(() => expect(app.insert?.buffer?.()).toContain(img.name));
		expect(app.insert?.buffer?.()).toBe(
			`Tide\n${ref(img)}\n pools fill twice a day.\n\nSecond paragraph.\n\nThird paragraph.`
		);
		prefs.set('justify', 'off');
	});

	it('beside an open block that gained lines, goes in after the block under the pointer', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);
		app.editBlock(pane(), 0, 4);
		await settled();
		const view = EditorView.findFromDOM(host)!;
		view.dispatch({ changes: { from: 0, insert: 'Kelp.\n\nWrack.\n\n' } });

		drag('drop', stopEl(1), transfer([asFile(img)]));

		await shows(img.name);
		expect(body()).toBe(
			`Kelp.\n\nWrack.\n\n${PARA}\n\nSecond paragraph.\n\n${ref(img)}\n\nThird paragraph.`
		);
	});

	it('inserts nothing for a file that is not an image, and says so', async () => {
		const txt = new File(['tide'], 'tide.txt', { type: 'text/plain' });

		expect(drag('drop', stopEl(0), transfer([txt]))).toBe(true);

		await vi.waitFor(() => expect(notice.text).toBe("can't add that file"));
		expect(body()).toBe(NOTE.body);
	});

	it('inserts the images of a drop with both kinds, and says so once', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);
		const flash = vi.spyOn(notice, 'flash');
		const txt = new File(['tide'], 'tide.txt', { type: 'text/plain' });

		drag('drop', stopEl(0), transfer([txt, asFile(img)]));

		await shows(img.name);
		expect(flash.mock.calls).toEqual([["can't add that file"]]);
	});

	it('with Vim keys on, inserts nothing', async () => {
		prefs.set('vim', 'on');
		open(NOTE);
		const insert = vi.spyOn(app, 'insertLinesAfter');

		drag('drop', stopEl(0), transfer([asFile(img)]));
		await new Promise((r) => setTimeout(r, 50));

		expect(insert).not.toHaveBeenCalled();
		expect(body()).toBe(NOTE.body);
		prefs.set('vim', 'off');
	});

	it('for a note that the device has as encrypted, lists the id before the line', async () => {
		vi.stubGlobal('devicePixelRatio', img.dpr);
		open({ ...NOTE, encrypted: true });
		const listedAt: boolean[] = [];
		const real = app.insertLinesAfter.bind(app);
		vi.spyOn(app, 'insertLinesAfter').mockImplementation((p, line, text) => {
			listedAt.push(listed('n1'));
			return real(p, line, text);
		});

		drag('drop', stopEl(0), transfer([asFile(img)]));

		await shows(img.name);
		expect(listedAt).toEqual([true]);
		expect((await readItem(img.name))?.notes['n1']).toMatchObject({
			plain: false,
			deleted: null
		});
	});
});

describe('with Vim keys on, a file dropped on the body', () => {
	beforeEach(async () => {
		prefs.set('vim', 'on');
		localStorage.removeItem('ashtwin-view');
		sessionStorage.removeItem('ashtwin-view');
		app.restored = false;
		vi.spyOn(notes, 'load').mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.loaded = true;
		});
		comp = mount(Page, { target: host });
		await vi.waitFor(() => expect(app.restored).toBe(true));
		await tick();
		flushSync();
	});

	afterEach(() => prefs.set('vim', 'off'));

	it('is prevented, and lets the drop in', async () => {
		app.openNote('n1');
		flushSync();
		const stop = await vi.waitFor(() => {
			const el = host.querySelector<HTMLElement>('.body [data-stop="0"]');
			expect(el).not.toBeNull();
			return el!;
		});
		const over = transfer([asFile(img)]);

		expect(drag('dragover', stop, over)).toBe(true);
		expect(over.dropEffect).not.toBe('none');
		expect(drag('drop', stop, transfer([asFile(img)]))).toBe(true);
		await new Promise((r) => setTimeout(r, 50));
		expect(notes.byId('n1')!.body).toBe(NOTE.body);
	});
});
