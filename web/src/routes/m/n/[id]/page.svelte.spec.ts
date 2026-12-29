import { flushSync, mount, unmount } from 'svelte';
import { EditorView } from '@codemirror/view';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '$lib/api/client';
import { loadMobileEditor } from '$lib/app/mobile-editor-chunk';
import { notice } from '$lib/app/notice.svelte';
import { CONTENT } from '$lib/notes/docs.svelte';
import { Saves, saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note, NoteMeta } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import Page from './+page.svelte';

const doc = vi.hoisted(() => ({
	acquires: [] as string[],
	releases: [] as string[],
	live: null as unknown,
	typing: null as string | null,
	committed: [] as (string | null)[],
	spliced: [] as string[]
}));

const readersApi = vi.hoisted(() => ({ readers: vi.fn(), setReaders: vi.fn() }));
const noteMeta = vi.hoisted(() => vi.fn((): Promise<NoteMeta> => new Promise(() => {})));

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	readers: readersApi.readers,
	setReaders: readersApi.setReaders,
	noteMeta
}));
vi.mock('$app/state', () => ({ page: { params: { id: 'n1' } } }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	pushState: vi.fn(),
	replaceState: vi.fn()
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$lib/notes/docs-chunk', () => ({
	docsLoaded: async () => {},
	mintedDoc: () => {
		throw new Error('no spec here mints an encrypted note');
	},
	docHas: async () => ({ mark: null, empty: true }),
	dropDoc: () => {},
	emptyAt: async () => false,
	logState: async () => new Uint8Array(),
	repairHeads: () => {},
	// the real docSynced is true once the doc is ready, synced or not
	docSynced: () => (doc.live as { ready?: boolean } | null)?.ready ?? false,
	acquireDoc: (id: string) => {
		doc.acquires.push(id);
		return {
			get live() {
				return doc.live;
			},
			whenReady: new Promise(() => {}),
			release: () => {
				doc.releases.push(id);
			}
		};
	},
	spliceBody: (_id: string, body: string) => {
		if (!(doc.live as { writable?: boolean } | null)?.writable) return false;
		doc.spliced.push(body);
		return true;
	},
	applyUpdates: () => null,
	applyLocal: () => false,
	docContains: () => false,
	goneDoc: async () => null,
	keptAs: async () => {},
	pullDoc: async () => {},
	localState: () => null,
	syncedState: () => null,
	docSettled: () => false,
	offlineEdit: async (state: Uint8Array, updates: Uint8Array[], from: string, body: string) =>
		(await import('$lib/notes/docs.svelte')).offlineEdit(state, updates, from, body),
	writeTags: () => false,
	typingHere: () => null,
	writeTyping: (_id: string, given: string) => {
		doc.typing = given;
		return true;
	},
	commitTitle: () => {
		doc.committed.push(doc.typing);
		doc.typing = null;
		return true;
	},
	linkInstead: () => false
}));

const BODY = 'first thought';

function ready(content: Y.Text, awareness: Awareness) {
	return {
		ready: true,
		get writable() {
			return !Object.values(storedSaves()).some((s) => s.note === 'n1');
		},
		content,
		awareness
	};
}

function seed(): { text: Y.Text; ydoc: Y.Doc; awareness: Awareness } {
	const note: Note = {
		id: 'n1',
		title: 'Evanescent',
		body: BODY,
		tags: [],
		created_at: '2026-07-13T00:00:00.000Z',
		updated_at: '2026-07-13T00:00:00.000Z'
	};
	notes.all = [note];
	notes.loaded = true;
	const ydoc = new Y.Doc();
	const text = ydoc.getText('content');
	ydoc.transact(() => text.insert(0, BODY), 'seed');
	const awareness = new Awareness(ydoc);
	doc.live = ready(text, awareness);
	return { text, ydoc, awareness };
}

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;
let teardown: (() => void) | null = null;

async function openSession() {
	// warm the chunk as the mobile layout does, so the tap takes the
	// synchronous mount path
	await loadMobileEditor();
	const handles = seed();
	target = document.createElement('div');
	document.body.append(target);
	app = mount(Page, { target });
	flushSync();
	teardown = () => {
		handles.awareness.destroy();
		handles.ydoc.destroy();
	};
	// the first render's id-change flush starts an empty drain, and a tap
	// before it settles would open the editor unbound
	await new Promise((r) => setTimeout(r, 0));
	target.querySelector<HTMLElement>('.md [data-line]')!.click();
	flushSync();
	const view = EditorView.findFromDOM(target.querySelector<HTMLElement>('.editor')!);
	handles.text.insert(0, '~');
	expect(view?.state.doc.toString(), 'session must open bound to the doc').toBe('~' + BODY);
	handles.text.delete(0, 1);
	return handles;
}

// The retry of a failed send fires during a later test and delivers that test's save.
saves.deliver = () => {};

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	teardown?.();
	teardown = null;
	doc.acquires.length = 0;
	doc.releases.length = 0;
	doc.spliced.length = 0;
	doc.live = null;
	notes.all = [];
	notes.loaded = false;
	notice.text = null;
	noteMeta.mockReset();
});

describe('mobile note page — collab session lifecycle', () => {
	it('survives the store patch its own keystrokes cause', async () => {
		const { text } = await openSession();

		// what the doc observer does after every coalesced keystroke batch
		text.insert(text.length, ' and more typing');
		notes.patchLocal('n1', text.toString(), 'edit');
		flushSync();

		expect(target!.querySelector('.cm-content'), 'editor must stay mounted').not.toBeNull();
		expect(target!.querySelector('textarea'), 'must not crash to the fallback').toBeNull();
		expect(doc.acquires).toEqual(['n1']);
		expect(doc.releases).toEqual([]);
	});

	it('a refused paste says so on the keyboard’s top edge', async () => {
		await openSession();

		const data = new DataTransfer();
		data.items.add(new File([new Uint8Array([0, 1, 2, 3])], 'x', { type: 'image/tiff' }));
		target!
			.querySelector('.cm-content')!
			.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, cancelable: true }));

		await vi.waitFor(() => {
			flushSync();
			expect(notice.text).toBe("can't paste image/tiff");
		});
	});

	it('releases the doc and closes the session when the note goes away', async () => {
		await openSession();

		notes.all = [];
		flushSync();

		expect(doc.releases).toEqual(['n1']);
		expect(target!.querySelector('.cm-content')).toBeNull();
	});
});

async function openUnbound(
	tap = (t: HTMLElement) => t.querySelector<HTMLElement>('.md [data-line]')!.click()
): Promise<EditorView> {
	await loadMobileEditor();
	const handles = seed();
	doc.live = null;
	target = document.createElement('div');
	document.body.append(target);
	app = mount(Page, { target });
	flushSync();
	teardown = () => {
		handles.awareness.destroy();
		handles.ydoc.destroy();
	};
	await new Promise((r) => setTimeout(r, 0));
	tap(target);
	flushSync();
	expect(target.querySelector('textarea'), 'an unready doc must not drop to a textarea').toBeNull();
	const view = EditorView.findFromDOM(target.querySelector<HTMLElement>('.editor')!);
	expect(view, 'an unready doc must open the editor').not.toBeNull();
	return view!;
}

/** The transaction the OS keyboard produces. */
function type(view: EditorView, at: number, insert: string) {
	view.dispatch({
		changes: { from: at, insert },
		selection: { anchor: at + insert.length },
		userEvent: 'input.type'
	});
	flushSync();
}

function stored() {
	const all = Object.values(storedSaves());
	expect(all).toHaveLength(1);
	return all[0]!;
}

describe('mobile note page — offline body saves', () => {
	beforeEach(() => {
		vi.spyOn(notes, 'state').mockRejectedValue(new Error('offline'));
		vi.spyOn(notes, 'update').mockRejectedValue(new Error('offline'));
	});

	afterEach(async () => {
		// Dismiss before the outer teardown unmounts, because removing a focused
		// editor fires focusout into a component that's gone.
		target?.querySelector<HTMLElement>('.cm-content')?.blur();
		await new Promise((r) => setTimeout(r, 0));
		for (const key of Object.keys(storedSaves())) storeSave(key, null);
		vi.restoreAllMocks();
	});

	it('offers [[ completion on a note whose doc is not ready', async () => {
		const view = await openUnbound();
		notes.all = [...notes.all, { ...notes.byId('n1')!, id: 'n2', title: 'Moss', body: '' }];
		type(view, BODY.length, ' [[Mo');
		await vi.waitUntil(() =>
			document.querySelector('.cm-tooltip-autocomplete')?.textContent?.includes('Moss')
		);
	});

	it('only saves the blank line a tap below opened once text follows it', async () => {
		const view = await openUnbound((t) => {
			const md = t.querySelector('.md')!.getBoundingClientRect();
			t.querySelector('.scroll')!.dispatchEvent(
				new MouseEvent('click', { bubbles: true, clientY: md.bottom + 20 })
			);
		});
		expect(view.state.doc.toString()).toBe(BODY);
		expect(storedSaves()).toEqual({});

		type(view, BODY.length, 'next');
		expect(stored()).toMatchObject({ base: BODY, body: BODY + '\n\nnext' });
	});

	it('stores every keystroke as one save from the body the editor opened on', async () => {
		const view = await openUnbound();
		type(view, BODY.length, ', one');
		window.dispatchEvent(new Event('blur'));
		type(view, view.state.doc.length, ', two');
		expect(stored()).toMatchObject({ note: 'n1', base: BODY, body: BODY + ', one, two' });
		expect(notes.update).not.toHaveBeenCalled();
	});

	it('closes on blur while offline, showing the stored edit', async () => {
		const view = await openUnbound();
		type(view, BODY.length, ', and more');
		view.contentDOM.blur();
		await new Promise((r) => setTimeout(r, 0));
		flushSync();

		expect(target!.querySelector('.cm-content')).toBeNull();
		expect(target!.querySelector('.md')!.textContent).toContain(BODY + ', and more');
		expect(target!.querySelector('.floaterr')).toBeNull();
		expect(stored().body).toBe(BODY + ', and more');
	});

	it('keeps an offline edit through a reload and lands it beside an edit made elsewhere', async () => {
		const server = new Y.Doc();
		const text = server.getText(CONTENT);
		text.insert(0, BODY);
		const log = [Y.encodeStateAsUpdate(server)];
		const view = await openUnbound();
		notes.all = notes.all.map((n) => ({ ...n, seq: 0 }));
		flushSync();

		type(view, BODY.length, ', and more');
		view.contentDOM.blur();
		await new Promise((r) => setTimeout(r, 0));

		text.delete(0, 'first'.length);
		text.insert(0, 'FIRST');
		log.push(Y.encodeStateAsUpdate(server));

		// This module's queue outlives the page, so its last send must fail
		// before the server is reachable again, as a closed page's would.
		void unmount(app!);
		app = null;
		await saves.drain();
		vi.mocked(notes.state).mockImplementation(async (_id, seq) => log[seq ?? log.length - 1]!);
		const reloaded = new Saves({
			hold: async () => {},
			release: () => {},
			apply: (_note, updates) => {
				for (const u of updates) Y.applyUpdate(server, u);
				return 0;
			},
			pull: async () => {},
			settled: () => true,
			whenReady: async (_note, then) => then(),
			writeTags: () => false,
			writeTitle: () => false,
			localState: () => null,
			syncedState: () => null,
			applyLocal: () => false
		});
		reloaded.deliver();
		await reloaded.drain();

		expect(text.toString()).toBe('FIRST thought, and more');
		expect(storedSaves()).toEqual({});
	});

	it('keeps a checkbox tick on a note whose doc is not ready as a stored edit', async () => {
		seed();
		doc.live = null;
		const before = '- [ ] moss\n- [ ] fern';
		notes.all = notes.all.map((n) => ({ ...n, body: before, seq: 0 }));
		target = document.createElement('div');
		document.body.append(target);
		app = mount(Page, { target });
		flushSync();
		await new Promise((r) => setTimeout(r, 0));

		target.querySelector<HTMLButtonElement>('button.cb')!.click();
		flushSync();
		await new Promise((r) => setTimeout(r, 0));

		expect(notes.byId('n1')!.body).toBe('- [x] moss\n- [ ] fern');
		expect(Object.values(storedSaves())).toMatchObject([
			{ note: 'n1', seq: 0, base: before, body: '- [x] moss\n- [ ] fern' }
		]);
		expect(notes.update).not.toHaveBeenCalled();
	});

	it('builds on the doc as it is now once a save has landed mid-session', async () => {
		const view = await openUnbound();
		notes.all = notes.all.map((n) => ({ ...n, seq: 0 }));
		type(view, BODY.length, ' one');
		expect(stored()).toMatchObject({ seq: 0, base: BODY, body: BODY + ' one' });

		for (const key of Object.keys(storedSaves())) storeSave(key, null);
		const ydoc = new Y.Doc();
		const awareness = new Awareness(ydoc);
		doc.live = ready(ydoc.getText('content'), awareness);
		type(view, view.state.doc.length, ' two');
		awareness.destroy();
		ydoc.destroy();
		expect(stored()).toMatchObject({ seq: null, base: BODY + ' one', body: BODY + ' one two' });
	});

	it('puts a tick on the owed save, not into the ready doc a second time', async () => {
		seed();
		const owed = '- [ ] moss, offline';
		notes.all = notes.all.map((n) => ({ ...n, body: owed, seq: 0 }));
		storeSave('k', { note: 'n1', seq: 0, base: '- [ ] moss', updates: [], sent: null, body: owed });
		target = document.createElement('div');
		document.body.append(target);
		app = mount(Page, { target });
		flushSync();
		await new Promise((r) => setTimeout(r, 0));

		target.querySelector<HTMLButtonElement>('button.cb')!.click();
		flushSync();

		expect(doc.spliced).toEqual([]);
		expect(storedSaves()).toMatchObject({ k: { base: '- [ ] moss', body: '- [x] moss, offline' } });
	});

	it('extends the owed save, not the doc, while the doc has not synced', async () => {
		await loadMobileEditor();
		const { text } = seed();
		storeSave('k', { note: 'n1', seq: 0, base: 'first', updates: [], sent: null, body: BODY });
		target = document.createElement('div');
		document.body.append(target);
		app = mount(Page, { target });
		flushSync();
		await new Promise((r) => setTimeout(r, 0));

		target.querySelector<HTMLElement>('.md [data-line]')!.click();
		flushSync();
		const view = EditorView.findFromDOM(target.querySelector<HTMLElement>('.editor')!)!;
		expect(view.state.doc.toString()).toBe(BODY);
		type(view, BODY.length, '!');

		expect(text.toString()).toBe(BODY);
		expect(storedSaves()).toMatchObject({ k: { base: 'first', body: BODY + '!' } });
	});
});

describe('mobile note page — someone else’s page', () => {
	function mountPage(body: string, owner: string) {
		const handles = seed();
		notes.all = [{ ...notes.byId('n1')!, body, owner }];
		target = document.createElement('div');
		document.body.append(target);
		app = mount(Page, { target });
		flushSync();
		teardown = () => {
			handles.awareness.destroy();
			handles.ydoc.destroy();
		};
	}

	afterEach(() => {
		notes.me = null;
		vi.restoreAllMocks();
	});

	const menuItems = () =>
		[...target!.querySelectorAll<HTMLElement>('.menusheet [role=menuitem]')].map((b) =>
			b.textContent!.trim()
		);

	it('has no rename or delete in its menu sheet', () => {
		notes.me = 'u-dev';
		mountPage(BODY, 'u-mira');
		expect(menuItems()).toEqual(['copy link', 'copy as markdown', 'copy as rich text']);
	});

	it('copies the page’s permalink from its menu sheet', () => {
		const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
		mountPage(BODY, 'u-dev');
		[...target!.querySelectorAll<HTMLButtonElement>('.menusheet [role=menuitem]')]
			.find((b) => b.textContent!.trim() === 'copy link')!
			.click();
		expect(write).toHaveBeenCalledWith(`${location.origin}/n/n1`);
	});

	function rename(): HTMLInputElement {
		const item = [...target!.querySelectorAll<HTMLButtonElement>('.menusheet [role=menuitem]')];
		item.find((b) => b.textContent!.trim() === 'rename')!.click();
		flushSync();
		return target!.querySelector<HTMLInputElement>('input.retitle')!;
	}

	function draftPage() {
		notes.me = 'u-dev';
		mountPage(BODY, 'u-dev');
		notes.all = [{ ...notes.byId('n1')!, titled: false }];
		flushSync();
		doc.committed = [];
		doc.typing = null;
	}

	const heading = () => target!.querySelector<HTMLElement>('.crest-band > h1')!;
	const field = () => target!.querySelector<HTMLInputElement>('input.retitle');
	const enter = (f: HTMLInputElement) => {
		f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		flushSync();
	};

	it('grays a draft’s heading, and a tap offers its label, caret at the end', () => {
		draftPage();
		expect(heading().classList.contains('draft-label')).toBe(true);
		heading().click();
		flushSync();
		const f = field()!;
		expect(f.value).toBe('Evanescent');
		expect(document.activeElement).toBe(f);
		expect([f.selectionStart, f.selectionEnd]).toEqual(['Evanescent'.length, 'Evanescent'.length]);
	});

	it('deletes a draft from the rows under the offered label, in two steps', async () => {
		const del = vi.spyOn(notes, 'delete').mockResolvedValue(undefined);
		draftPage();
		heading().click();
		flushSync();
		const remove = () =>
			[...target!.querySelectorAll<HTMLButtonElement>('.menusheet.offer [role=menuitem]')].at(-1)!;
		expect(remove().textContent!.trim()).toBe('delete note');
		remove().click();
		flushSync();
		expect(remove().textContent!.trim()).toBe('really delete?');
		expect(del).not.toHaveBeenCalled();
		remove().click();
		expect(del).toHaveBeenCalledWith('n1');
		expect(doc.committed).toEqual([]);
	});

	it('takes the offered label as the title on Enter', () => {
		draftPage();
		heading().click();
		flushSync();
		enter(field()!);
		expect(doc.committed).toEqual(['Evanescent']);
		expect(field()).toBeNull();
	});

	it('offers a blank field, not the placeholder label, on a draft with no words', () => {
		draftPage();
		notes.all = [{ ...notes.byId('n1')!, title: 'untitled', body: '' }];
		flushSync();
		heading().click();
		flushSync();
		expect(field()!.value).toBe('');
		enter(field()!);
		expect(doc.committed).not.toContain('untitled');
	});

	it('keeps a draft when its untouched label is left', () => {
		draftPage();
		heading().click();
		flushSync();
		field()!.blur();
		flushSync();
		expect(doc.committed).toEqual([]);
		expect(field()).toBeNull();
	});

	it('renames a draft from the sheet with what is typed', () => {
		draftPage();
		const f = rename();
		expect(f.value).toBe('Evanescent');
		f.value = 'Kelp forest';
		f.dispatchEvent(new Event('input', { bubbles: true }));
		expect(doc.typing).toBe('Kelp forest');
		f.blur();
		flushSync();
		expect(doc.committed).toEqual(['Kelp forest']);
	});

	function sharedPage(shared = true) {
		notes.me = 'u-dev';
		mountPage(BODY, 'u-dev');
		const mine = { ...notes.byId('n1')!, title: 'Journal', private: true };
		notes.all = [
			{ ...mine, shared },
			{ ...mine, id: 'n2', title: 'Diary' }
		];
		flushSync();
		doc.committed = [];
		doc.typing = null;
	}

	const type = (f: HTMLInputElement, title: string) => {
		f.value = title;
		f.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
	};
	const line = () => target!.querySelector('.taken-row');

	it('keeps a title her other private note has in a shared note’s open field, with the line', () => {
		sharedPage();
		const f = rename();
		type(f, 'diary');
		enter(f);
		expect(doc.committed).toEqual([]);
		expect(field()!.value).toBe('diary');
		expect(line()!.textContent).toContain('titled Diary, which is already your page');
		f.blur();
		flushSync();
		expect(doc.committed).toEqual([]);
		expect(field()).toBe(f);

		[...line()!.querySelectorAll('button')]
			.find((b) => b.textContent === 'choose another title')!
			.click();
		flushSync();
		expect(document.activeElement).toBe(f);
		expect([f.selectionStart, f.selectionEnd]).toEqual([0, 'diary'.length]);

		type(f, 'Diary two');
		expect(line()).toBeNull();
		enter(f);
		expect(doc.committed).toEqual(['Diary two']);
		expect(field()).toBeNull();
	});

	it('closes a shared note’s field once the kept title is linked instead', () => {
		sharedPage();
		const f = rename();
		type(f, 'Diary');
		enter(f);
		[...line()!.querySelectorAll('button')].find((b) => b.textContent === 'link to it')!.click();
		flushSync();
		expect(field()).toBeNull();
		expect(line()).toBeNull();
		expect(doc.committed).toEqual([]);
	});

	it('commits that title in a private note that is not shared, where the server answers', () => {
		sharedPage(false);
		const f = rename();
		type(f, 'Diary');
		enter(f);
		expect(doc.committed).toEqual(['Diary']);
		expect(field()).toBeNull();
	});

	it('opens the sheet on a titled note’s heading tap', () => {
		notes.me = 'u-dev';
		mountPage(BODY, 'u-dev');
		expect(heading().classList.contains('draft-label')).toBe(false);
		heading().click();
		flushSync();
		expect(field()).toBeNull();
	});

	it('opens a titled note’s field on its title', () => {
		notes.me = 'u-dev';
		mountPage(BODY, 'u-dev');
		expect(rename().value).toBe('Evanescent');
	});

	it('keeps rename and delete on the viewer’s own page', () => {
		notes.me = 'u-dev';
		mountPage(BODY, 'u-dev');
		expect(menuItems()).toEqual([
			'rename',
			'copy link',
			'copy as markdown',
			'copy as rich text',
			'delete note'
		]);
	});

	it('opens a link only a stub names through discovery, from this note', async () => {
		const { goto } = await import('$app/navigation');
		const discover = vi.spyOn(notes, 'discover').mockResolvedValue({
			id: 'tp',
			owner: 'u-mira',
			title: 'Tidepools',
			body: '',
			tags: [],
			created_at: '2026-07-13T00:00:00.000Z',
			updated_at: '2026-07-13T00:00:00.000Z'
		});
		mountPage('to the [[Tidepools]]', 'u-dev');
		target!.querySelector<HTMLButtonElement>('.md button.link')!.click();
		expect(discover).toHaveBeenCalledWith('Tidepools', 'n1');
		await vi.waitFor(() => expect(goto).toHaveBeenCalledWith('/m/n/[id]'));
	});
});

describe('mobile note page — who can read the note', () => {
	function mountPage(over: Partial<Note> = {}) {
		const handles = seed();
		notes.all = [{ ...notes.byId('n1')!, owner: 'u-dev', ...over }];
		target = document.createElement('div');
		document.body.append(target);
		app = mount(Page, { target });
		flushSync();
		teardown = () => {
			handles.awareness.destroy();
			handles.ydoc.destroy();
		};
	}

	beforeEach(() => {
		notes.me = 'u-dev';
		readersApi.readers.mockReset();
		readersApi.setReaders.mockReset();
		readersApi.readers.mockResolvedValue({ state: 'public', people: [] });
	});

	afterEach(() => {
		notes.me = null;
	});

	const mark = () => target!.querySelector<HTMLButtonElement>('.meta .readers-mark');
	const sheet = () => target!.querySelector<HTMLElement>('section.sheet:has(.readers)')!;
	const row = (word: string) =>
		[...sheet().querySelectorAll<HTMLButtonElement>('.opt')].find(
			(b) => b.textContent.trim() === word
		)!;
	const settle = async () => {
		await new Promise((r) => setTimeout(r));
		flushSync();
	};
	const tap = (el: HTMLElement) => {
		el.click();
		flushSync();
	};

	it('shows the mark on the viewer’s own note, before the dateline and outside it', () => {
		mountPage({ private: true });
		const stamp = target!.querySelector('.meta .stamp')!;
		expect(mark()!.getAttribute('aria-label')).toBe('private');
		expect(mark()!.classList.contains('phone')).toBe(true);
		expect(mark()!.nextElementSibling).toBe(stamp);
		expect(stamp.contains(mark())).toBe(false);
	});

	it("doesn't show a mark on a note that someone else owns", () => {
		mountPage({ owner: 'u-mira' });
		expect(target!.querySelector('.meta .stamp')).not.toBeNull();
		expect(mark()).toBeNull();
	});

	it('opens a sheet with the three choices on a tap, and asks who reads the note', async () => {
		mountPage();
		expect(target!.querySelector('.readers')).toBeNull();
		expect(readersApi.readers).not.toHaveBeenCalled();
		tap(mark()!);
		await settle();
		expect(sheet().inert).toBe(false);
		expect(sheet().getAttribute('role')).toBe('dialog');
		expect(sheet().querySelector('.readers.phone')).not.toBeNull();
		expect([...sheet().querySelectorAll('.opt')].map((b) => b.textContent.trim())).toEqual([
			'public',
			'private',
			'people'
		]);
		expect(sheet().querySelector('.opt.chosen')!.textContent.trim()).toBe('public');
		expect(readersApi.readers).toHaveBeenCalledExactlyOnceWith('n1');
		expect(mark()!.getAttribute('aria-expanded')).toBe('true');
		// unlike the desktop's mark, this one has no wash while its card is open
		target!.style.setProperty('--hairline', '#888');
		expect(getComputedStyle(mark()!).backgroundColor).toBe('rgba(0, 0, 0, 0)');
		expect(target!.querySelector('.meta-card')).toBeNull();
	});

	it('changes the mark in place when the server answers a tap on a row', async () => {
		readersApi.setReaders.mockImplementation(async () => ({
			note: { ...notes.byId('n1')!, private: true },
			state: 'private',
			people: []
		}));
		mountPage();
		tap(mark()!);
		await settle();
		const button = mark();
		tap(row('private'));
		await settle();
		expect(readersApi.setReaders).toHaveBeenCalledExactlyOnceWith('n1', 'private', undefined);
		expect(mark()).toBe(button);
		expect(mark()!.getAttribute('aria-label')).toBe('private');
		expect(sheet().querySelector('.opt.chosen')!.textContent.trim()).toBe('private');
		expect(sheet().inert).toBe(false);
	});

	it('sends a refusal to the notice over the sheet, with the doc’s title', async () => {
		readersApi.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		mountPage({ private: true });
		(doc.live as { meta?: unknown }).meta = { get: () => 'Tidepools' };
		tap(mark()!);
		await settle();
		tap(row('public'));
		await settle();
		expect(notice.text).toBe("There's already a public note called Tidepools.");
		expect(sheet().textContent).not.toContain('Tidepools');
		expect(sheet().querySelector('.opt.chosen')!.textContent.trim()).toBe('private');
	});

	it('keeps its content through the slide down, and draws it new at the next open', async () => {
		mountPage();
		tap(mark()!);
		await settle();
		tap(row('people'));
		await settle();
		expect(sheet().querySelector('.opt.chosen')!.textContent.trim()).toBe('people');
		tap(
			target!.querySelector<HTMLElement>('.backdrop.visible') ??
				(sheet().previousElementSibling as HTMLElement)
		);
		await settle();
		expect(sheet().inert).toBe(true);
		expect(sheet().querySelector('.readers')).not.toBeNull();
		const asks = readersApi.readers.mock.calls.length;
		tap(mark()!);
		await settle();
		expect(sheet().inert).toBe(false);
		expect(readersApi.readers).toHaveBeenCalledTimes(asks + 1);
		expect(sheet().querySelector('.opt.chosen')!.textContent.trim()).toBe('public');
	});

	it('empties the handle field on Escape and leaves the sheet open', async () => {
		mountPage({ private: true, shared: true });
		readersApi.readers.mockResolvedValue({
			state: 'shared',
			people: [{ id: 'u-mira', handle: 'mira', hue: 330 }]
		});
		tap(mark()!);
		// a sheet not yet measured is hidden, and a hidden field doesn't take focus
		await vi.waitFor(() => expect(sheet().style.visibility).toBe('visible'));
		await settle();
		const input = sheet().querySelector<HTMLInputElement>('.field')!;
		input.focus();
		input.value = 'ca';
		input.dispatchEvent(new InputEvent('input', { bubbles: true }));
		await settle();
		input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		await settle();
		expect(input.value).toBe('');
		expect(sheet().inert).toBe(false);
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
		flushSync();
		expect(sheet().inert).toBe(true);
	});
});

describe('mobile note page — the page card', () => {
	it('wraps a long title inside the tag row', async () => {
		const title = 'reading list '.repeat(12) + 'x'.repeat(90);
		noteMeta.mockResolvedValueOnce({
			edits: 1,
			found: { at: '2026-07-14T00:00:00.000Z', via: 'link', from: { id: 'n2', title } }
		});
		const handles = seed();
		target = document.createElement('div');
		target.style.setProperty('--space-4', '16px');
		document.body.append(target);
		app = mount(Page, { target });
		flushSync();
		teardown = () => {
			handles.awareness.destroy();
			handles.ydoc.destroy();
		};
		target.querySelector<HTMLElement>('.meta .dateline')!.click();
		await new Promise((r) => setTimeout(r));
		flushSync();
		const card = target.querySelector('.meta-card')!;
		expect(card.textContent).toContain(title);
		const box = card.getBoundingClientRect();
		const row = target.querySelector('.meta')!.getBoundingClientRect();
		expect(box.left).toBeGreaterThanOrEqual(row.left);
		expect(box.right).toBeLessThanOrEqual(row.right);
	});
});

describe('mobile note page — a note the corpus lacks', () => {
	function mountMissing(cached: boolean) {
		notes.loaded = true;
		notes.cached = cached;
		target = document.createElement('div');
		document.body.append(target);
		app = mount(Page, { target });
		flushSync();
		return target.querySelector('.missing p')?.textContent;
	}

	afterEach(() => {
		notes.cached = false;
	});

	it('is not found in a fetched corpus', () => {
		expect(mountMissing(false)).toBe('note not found');
	});

	it('is not available offline in the offline copy', () => {
		expect(mountMissing(true)).toBe('not available offline');
	});
});
