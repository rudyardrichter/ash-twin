import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { goto } from '$app/navigation';
import { notice } from '$lib/app/notice.svelte';
import { VECTORS, wipeImages } from '$lib/blobs/blob-testing';
import { readItem } from '$lib/blobs/images-db';
import { applyEdits, editsOnto } from '$lib/notes/diff';
import { forgetMinted, isMinted } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import { TITLE_CHARS_NOTICE } from '$lib/notes/title';
import type { Note } from '$lib/notes/types';
import { savedNotes, storedSaves, storeSave, type Save } from '$lib/notes/unsynced';

import Page from './+page.svelte';

const chunk = vi.hoisted(() => ({ warm: true, broken: false }));
const doc = vi.hoisted(() => ({
	bodies: [] as string[],
	typed: [] as string[],
	commits: 0,
	held: null as string | null,
	typing: null as string | null,
	draft: '',
	/** False while a save the doc lacks is pending. */
	writable: true,
	/** The save queue's `hold` calls `acquireDoc` too, and must get the page's doc. */
	ydoc: null as Y.Doc | null,
	meta: null as Y.Map<unknown> | null,
	synced: false,
	firstSync: Promise.resolve(),
	/** Resolves the doc's first sync. */
	sync: () => {}
}));

vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	pushState: vi.fn(),
	replaceState: vi.fn()
}));

vi.mock('$lib/app/mobile-editor-chunk', async () => {
	const real = await import('$lib/app/mobile-editor');
	const broken = {
		mountMobileEditor: () => {
			throw new Error('mount failed');
		}
	};
	return { mobileEditorNow: () => (chunk.broken ? broken : chunk.warm ? real : null) };
});

// The socket syncs when `doc.synced` is set or at `doc.sync()`. Before that the corpus gives
// a title's holder, and after it only the marker does.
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
	docSynced: () => false,
	acquireDoc: () => {
		if (!doc.ydoc) {
			doc.ydoc = new Y.Doc();
			doc.meta = doc.ydoc.getMap<unknown>('meta');
			if (doc.held !== null) doc.meta.set('title', doc.held);
			if (doc.typing !== null) doc.meta.set('typing', doc.typing);
			if (doc.draft) doc.ydoc.getText('content').insert(0, doc.draft);
			doc.firstSync = doc.synced
				? Promise.resolve()
				: new Promise<void>((resolve) => (doc.sync = resolve));
		}
		return {
			whenReady: Promise.resolve({
				content: doc.ydoc.getText('content'),
				meta: doc.meta,
				get writable() {
					return doc.writable;
				},
				whenSynced: doc.firstSync
			}),
			release: () => {}
		};
	},
	spliceBody: (_id: string, body: string, from?: string) => {
		if (!doc.writable) return false;
		doc.bodies.push(body);
		const text = doc.ydoc!.getText('content');
		if (text.toString() !== body) applyEdits(text, editsOnto(text.toString(), body, from));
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
	offlineEdit: async () => null,
	typingHere: () => null,
	writeTyping: (_id: string, given: string) => {
		doc.typed.push(given);
		doc.meta?.set('typing', given);
		return true;
	},
	commitTitle: () => {
		doc.commits++;
		const typing = doc.meta?.get('typing');
		if (typeof typing === 'string') {
			if (typing.trim()) doc.meta!.set('title', typing.trim());
			else doc.meta!.delete('title');
			doc.meta!.delete('typing');
		}
		return true;
	},
	writeTags: () => true
}));

const TITLES: Note[] = [
	{
		id: 'render-farm',
		title: 'render farm',
		body: '',
		tags: [],
		created_at: new Date(0).toISOString(),
		updated_at: new Date().toISOString()
	}
];

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

/** `resumed` is read at component init, so the draft key must be set before
    mount. */
function open(draft?: string, saved?: Save): HTMLElement {
	localStorage.clear();
	if (draft) localStorage.setItem('ashtwin:capture-draft', draft);
	if (saved) storeSave('s1', saved);
	doc.bodies.length = 0;
	doc.typed.length = 0;
	doc.commits = 0;
	doc.ydoc = null;
	notes.all = TITLES;
	notes.loaded = true;
	target = document.createElement('div');
	document.body.append(target);
	app = mount(Page, { target });
	flushSync();
	return target;
}

function tapBody(el: HTMLElement) {
	el.querySelector('textarea')!.dispatchEvent(
		new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
	);
	flushSync();
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	chunk.warm = true;
	chunk.broken = false;
	localStorage.clear();
	doc.held = null;
	doc.typing = null;
	doc.draft = '';
	doc.writable = true;
	notice.clear();
});

function type(el: HTMLElement, text: string) {
	const ta = el.querySelector('textarea')!;
	ta.value = text;
	ta.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}

describe('capture', () => {
	it('the first tap on the body swaps in the editor and takes the focus', () => {
		const el = open();
		tapBody(el);
		expect(el.querySelector('textarea')).toBeNull();
		expect(el.querySelector('.body')!.contains(document.activeElement)).toBe(true);
	});

	it('`[[` completes a title, and the link lands in the doc', async () => {
		const el = open();
		tapBody(el);
		const view = EditorView.findFromDOM(el.querySelector<HTMLElement>('.body')!)!;
		view.dispatch({
			changes: { from: 0, insert: 'see [[r' },
			selection: { anchor: 7 },
			userEvent: 'input.type'
		});
		// parented on the body, so the route's clipped editor box can't cut it off
		const row = await vi.waitUntil(() =>
			document.querySelector<HTMLElement>('.cm-tooltip-autocomplete li')
		);
		row.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
		expect(doc.bodies.at(-1)).toBe('see [[render farm]]');
	});

	it('does not offer the capture as a link from itself', async () => {
		const el = open();
		const input = el.querySelector<HTMLInputElement>('.title')!;
		input.focus();
		await userEvent.keyboard('see ev');
		input.blur();
		const id = localStorage.getItem('ashtwin:capture-draft')!;
		const stamp = new Date().toISOString();
		const own = { id, title: 'see ev', titled: true, body: '', tags: [] };
		const evergreen = { ...own, id: 'evergreen', title: 'Evergreen notes' };
		notes.all = [own, evergreen, ...TITLES].map((n) => ({
			...n,
			created_at: stamp,
			updated_at: stamp
		}));
		tapBody(el);
		const view = EditorView.findFromDOM(el.querySelector<HTMLElement>('.body')!)!;
		view.dispatch({
			changes: { from: 0, insert: 'see [[ev' },
			selection: { anchor: 8 },
			userEvent: 'input.type'
		});
		await vi.waitUntil(() => document.querySelector('.cm-tooltip-autocomplete li'));
		const rows = [...document.querySelectorAll('.cm-tooltip-autocomplete .cm-completionLabel')];
		expect(rows.map((r) => r.textContent)).toEqual(['Evergreen notes']);
	});

	it('a cold chunk keeps the textarea: capture never waits on a fetch', () => {
		chunk.warm = false;
		const el = open();
		tapBody(el);
		expect(el.querySelector('textarea')).not.toBeNull();
	});

	it('the textarea keeps the visit once it has it, warm chunk or not', () => {
		chunk.warm = false;
		const el = open();
		tapBody(el);
		chunk.warm = true;
		tapBody(el);
		expect(el.querySelector('textarea')).not.toBeNull();
		type(el, 'a thought');
		type(el, '');
		tapBody(el);
		expect(el.querySelector('textarea')).not.toBeNull();
	});

	it('a mount that throws falls back to the textarea rather than nothing', () => {
		chunk.broken = true;
		const el = open();
		tapBody(el);
		expect(el.querySelector('textarea')).not.toBeNull();
	});

	it('claims its id again when a refresh forgot it as empty mid-capture', () => {
		const el = open();
		type(el, 'a');
		const id = localStorage.getItem('ashtwin:capture-draft')!;
		type(el, '');
		forgetMinted([id]);
		type(el, 'the real capture');
		expect(isMinted(id)).toBe(true);
		forgetMinted([id]);
	});

	it('a resumed draft keeps the textarea', () => {
		const el = open('01hzzz');
		tapBody(el);
		expect(el.querySelector('textarea')).not.toBeNull();
	});

	it('mints its id before a pasted image writes its item, so the image goes plain for the note', async () => {
		const image = VECTORS[0]!;
		vi.stubGlobal('devicePixelRatio', image.dpr);
		await wipeImages();
		const el = open();
		tapBody(el);
		const data = new DataTransfer();
		data.items.add(new File([image.bytes], 'pasted', { type: image.type }));
		el.querySelector('.cm-content')!.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
		);

		await vi.waitFor(() => expect(doc.bodies.at(-1)).toContain(`![](${image.name})`));

		const id = localStorage.getItem('ashtwin:capture-draft')!;
		expect(isMinted(id)).toBe(true);
		const answers = (await readItem(image.name))?.notes[id];
		expect(answers).toMatchObject({ plain: true, deleted: null });
		expect(answers?.pasted).toBeTypeOf('number');
		forgetMinted([id]);
		await wipeImages();
		vi.unstubAllGlobals();
	});

	it("doesn't read a stored save on each keystroke into a writable doc", async () => {
		const el = open();
		tapBody(el);
		await userEvent.keyboard('a');
		// The upload of the image pasted above reads the saves at any time, unless they're cached.
		savedNotes();
		const read = vi.spyOn(Storage.prototype, 'getItem');
		await userEvent.keyboard('bcdefgh');
		expect(doc.bodies.at(-1)).toBe('abcdefgh');
		// The store reads them on its own timers too, which can run here on a slow machine.
		const reads = read.mock.calls.filter(([k]) => k.startsWith('ashtwin:saves'));
		expect(reads.length).toBeLessThan('bcdefgh'.length);
		read.mockRestore();
	});
});

describe('a resumed draft whose doc has a pending save', () => {
	async function resumed(saved?: Save): Promise<HTMLTextAreaElement> {
		doc.draft = 'alpha';
		doc.writable = false;
		const ta = open('01hzzz', saved).querySelector('textarea')!;
		const shown = saved?.body ?? 'alpha';
		await vi.waitFor(() => expect(ta.value).toBe(shown));
		ta.focus();
		ta.setSelectionRange(shown.length, shown.length);
		return ta;
	}

	it('shows the body the save holds, and types on top of that save', async () => {
		const save = {
			note: '01hzzz',
			seq: 0,
			base: 'alpha',
			updates: [],
			sent: null,
			body: 'alpha beta'
		};
		await resumed(save);
		await userEvent.keyboard('!');
		expect(storedSaves()).toEqual({ s1: { ...save, body: 'alpha beta!' } });
	});

	it('stores what is typed before the save lands', async () => {
		await resumed();
		await userEvent.keyboard(' gamma');
		expect(Object.values(storedSaves())).toMatchObject([
			{ note: '01hzzz', base: 'alpha', body: 'alpha gamma' }
		]);
	});

	it('only writes the keystroke once it lands, keeping the edit the field never showed', async () => {
		await resumed();
		doc.ydoc!.getText('content').insert(5, ' beta');
		doc.writable = true;
		await userEvent.keyboard('!');
		expect(doc.ydoc!.getText('content').toString()).toBe('alpha beta!');
	});
});

describe('a resumed draft whose doc is behind the server', () => {
	async function resumed(draft: string): Promise<HTMLElement> {
		doc.draft = draft;
		const el = open('01hzzz');
		await vi.waitFor(() => expect(doc.ydoc).not.toBeNull());
		await vi.waitFor(() => expect(el.querySelector('textarea')!.value).toBe(draft));
		return el;
	}

	async function sync(change: () => void) {
		change();
		doc.sync();
		await doc.firstSync;
		flushSync();
	}

	it('shows the text that the first sync brings, and types after it', async () => {
		const el = await resumed('reload 12');
		const ta = el.querySelector('textarea')!;
		await sync(() => doc.ydoc!.getText('content').insert(9, '34'));
		expect(ta.value).toBe('reload 1234');
		ta.focus();
		ta.setSelectionRange(11, 11);
		await userEvent.keyboard('!');
		expect(doc.ydoc!.getText('content').toString()).toBe('reload 1234!');
	});

	it('shows a note that the device had nothing of', async () => {
		const el = await resumed('');
		await sync(() => doc.ydoc!.getText('content').insert(0, 'the whole note'));
		expect(el.querySelector('textarea')!.value).toBe('the whole note');
	});

	it('leaves a body that the person is in, and the doc keeps both texts', async () => {
		const el = await resumed('alpha');
		const ta = el.querySelector('textarea')!;
		ta.focus();
		ta.setSelectionRange(5, 5);
		await sync(() => doc.ydoc!.getText('content').insert(5, ' beta'));
		expect(ta.value).toBe('alpha');
		expect(ta.selectionStart).toBe(5);
		await userEvent.keyboard('!');
		expect(doc.ydoc!.getText('content').toString()).toBe('alpha beta!');
	});

	it('shows the text in a body that the person typed in and left', async () => {
		const el = await resumed('alpha');
		const ta = el.querySelector('textarea')!;
		ta.focus();
		ta.setSelectionRange(5, 5);
		await userEvent.keyboard(' gamma');
		el.querySelector<HTMLInputElement>('.title')!.focus();
		await sync(() => doc.ydoc!.getText('content').insert(5, ' beta'));
		expect(ta.value).toBe('alpha beta gamma');
	});

	it('leaves a body whose text is in a pending save', async () => {
		const save = {
			note: '01hzzz',
			seq: 0,
			base: 'alpha',
			updates: [],
			sent: null,
			body: 'alpha beta'
		};
		doc.draft = 'alpha';
		doc.writable = false;
		const ta = open('01hzzz', save).querySelector('textarea')!;
		await vi.waitFor(() => expect(ta.value).toBe('alpha beta'));
		await sync(() => doc.ydoc!.getText('content').insert(5, ' zeta'));
		expect(ta.value).toBe('alpha beta');
	});

	it('leaves a title that the person typed before the doc loaded', async () => {
		doc.typing = 'pl';
		doc.draft = 'alpha';
		const el = open('01hzzz');
		const input = el.querySelector<HTMLInputElement>('.title')!;
		input.value = 'groceries';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await vi.waitFor(() => expect(doc.typed.at(-1)).toBe('groceries'));
		await sync(() => doc.meta!.set('typing', 'plan'));
		expect(input.value).toBe('groceries');
	});
});

describe('the capture title', () => {
	it('drops the characters a title may not contain and says so', async () => {
		const el = open();
		const input = el.querySelector<HTMLInputElement>('.title')!;
		input.focus();
		await userEvent.keyboard('moss[[ and |lichen]');
		expect(input.value).toBe('moss and lichen');
		expect(doc.typed.at(-1)).toBe('moss and lichen');
		expect(notice.text).toBe(TITLE_CHARS_NOTICE);
	});

	it('leaves the caret where the dropped character was typed', async () => {
		const el = open();
		const input = el.querySelector<HTMLInputElement>('.title')!;
		input.focus();
		await userEvent.keyboard('moss lichen');
		input.setSelectionRange(4, 4);
		await userEvent.keyboard('[[');
		expect(input.value).toBe('moss lichen');
		expect(input.selectionStart).toBe(4);
	});

	it('cleans a stored title on the way back in', async () => {
		doc.held = 'a|b';
		const el = open('01hzzz');
		const input = el.querySelector<HTMLInputElement>('.title')!;
		await vi.waitFor(() => expect(input.value).toBe('ab'));
		expect(doc.typed.at(-1)).toBe('ab');
		expect(notice.text).toBe(TITLE_CHARS_NOTICE);
	});

	it('opens blank, whatever was flashed on the screen before it', () => {
		notice.flash('image too large (max 10 MiB)');
		open();
		expect(notice.text).toBeNull();
	});

	it('only writes the typing while it is typed, and commits on Enter', async () => {
		const el = open();
		const input = el.querySelector<HTMLInputElement>('.title')!;
		input.focus();
		await userEvent.keyboard('moss');
		expect(doc.typed.at(-1)).toBe('moss');
		expect(doc.commits).toBe(0);
		await userEvent.keyboard('{Enter}');
		expect(doc.commits).toBe(1);
		expect(document.activeElement).not.toBe(input);
	});

	it('commits when the field loses focus', async () => {
		const el = open();
		const input = el.querySelector<HTMLInputElement>('.title')!;
		input.focus();
		await userEvent.keyboard('moss');
		input.blur();
		expect(doc.commits).toBe(1);
	});

	it('commits on pagehide and when the screen closes', async () => {
		const el = open();
		el.querySelector<HTMLInputElement>('.title')!.focus();
		await userEvent.keyboard('moss');
		window.dispatchEvent(new PageTransitionEvent('pagehide'));
		expect(doc.commits).toBe(1);
		void unmount(app!);
		app = null;
		expect(doc.commits).toBeGreaterThan(1);
	});

	it('reopens a title the page died typing, over the one committed', async () => {
		doc.held = 'moss';
		doc.typing = 'moss and lich';
		const el = open('01hzzz');
		const input = el.querySelector<HTMLInputElement>('.title')!;
		await vi.waitFor(() => expect(input.value).toBe('moss and lich'));
		expect(doc.typed).toEqual([]);
		expect(doc.commits).toBe(0);
	});

	it('says nothing about a title that has none', async () => {
		const el = open();
		el.querySelector<HTMLInputElement>('.title')!.focus();
		await userEvent.keyboard('moss');
		expect(doc.typed.at(-1)).toBe('moss');
		expect(notice.text).toBeNull();
	});
});

describe('a capture whose title is taken', () => {
	const tidepools: Note = {
		id: 'n-mira',
		owner: 'u-mira',
		title: 'Tidepools',
		body: 'anemones',
		tags: [],
		created_at: new Date(0).toISOString(),
		updated_at: new Date(0).toISOString()
	};

	/** Uses the textarea, because the editor doesn't take a draft the page composed before
	    it mounted. */
	async function heldCapture(body: string) {
		chunk.warm = false;
		const el = open();
		notes.me = 'u-dev';
		notes.all = [...TITLES, tidepools];
		if (body) type(el, body);
		const input = el.querySelector<HTMLInputElement>('.title')!;
		input.focus();
		await userEvent.keyboard('Tidepools');
		return { el, input };
	}

	afterEach(() => {
		doc.synced = false;
		notes.me = null;
		vi.restoreAllMocks();
		vi.mocked(goto).mockClear();
	});

	it('says whose page it is once the title commits, and keeps every character', async () => {
		const { el, input } = await heldCapture('saw three anemones close');
		expect(el.querySelector('.taken')).toBeNull();
		await userEvent.keyboard('{Enter}');
		const line = await vi.waitUntil(() => el.querySelector('.taken'));
		expect(line.textContent).toMatch(
			/^\s*Tidepools is someone else's page\.\s*link to it\s*choose another title\s*$/
		);
		expect(input.value).toBe('Tidepools');
		expect(doc.meta!.get('title')).toBe('Tidepools');
		expect(doc.bodies.at(-1)).toBe('saw three anemones close');
	});

	it('"link to it" drops the title and links from the last line', async () => {
		const { el, input } = await heldCapture('saw three anemones close');
		await userEvent.keyboard('{Enter}');
		const link = await vi.waitUntil(() =>
			[...el.querySelectorAll<HTMLButtonElement>('.taken .act')].find(
				(b) => b.textContent === 'link to it'
			)
		);
		link.click();
		flushSync();
		expect(input.value).toBe('');
		expect(doc.meta!.has('title')).toBe(false);
		expect(doc.bodies.at(-1)).toBe('saw three anemones close\n\n[[Tidepools]]');
		expect(el.querySelector('.taken')).toBeNull();
	});

	it('offers no link from an empty body, and keeps the line', async () => {
		const { el } = await heldCapture('');
		await userEvent.keyboard('{Enter}');
		const line = await vi.waitUntil(() => el.querySelector('.taken'));
		const acts = [...line.querySelectorAll('.act')].map((b) => b.textContent);
		expect(acts).toEqual(['choose another title']);
	});

	it('"choose another title" selects the title to type over', async () => {
		const { el, input } = await heldCapture('saw three anemones close');
		await userEvent.keyboard('{Enter}');
		const choose = await vi.waitUntil(() =>
			[...el.querySelectorAll<HTMLButtonElement>('.taken .act')].find(
				(b) => b.textContent === 'choose another title'
			)
		);
		choose.click();
		expect(document.activeElement).toBe(input);
		expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'Tidepools'.length]);
		expect(el.querySelector('.taken')).not.toBeNull();
	});

	it('opening the page only deletes an empty capture once the create answers', async () => {
		doc.synced = true;
		const { el } = await heldCapture('');
		await userEvent.keyboard('{Enter}');
		doc.meta!.set('taken', { title: 'Tidepools', id: 'n-mira', owner: 'u-mira' });
		let answer!: (n: Note) => void;
		vi.spyOn(notes, 'create').mockReturnValue(new Promise((r) => (answer = r)));
		const del = vi.spyOn(notes, 'delete').mockResolvedValue();
		(await vi.waitUntil(() => el.querySelector<HTMLButtonElement>('.taken .held'))).click();
		await Promise.resolve();
		expect(notes.create).toHaveBeenCalledWith({ title: 'Tidepools' });
		expect(del).not.toHaveBeenCalled();
		answer(tidepools);
		await vi.waitFor(() => expect(goto).toHaveBeenCalledWith('/m/n/n-mira'));
		expect(del).toHaveBeenCalledWith(localStorage.getItem('ashtwin:capture-draft'));
	});

	it('keeps a capture the server has not answered for', async () => {
		const { el } = await heldCapture('');
		await userEvent.keyboard('{Enter}');
		vi.spyOn(notes, 'create').mockResolvedValue(tidepools);
		const del = vi.spyOn(notes, 'delete').mockResolvedValue();
		(await vi.waitUntil(() => el.querySelector<HTMLButtonElement>('.taken .held'))).click();
		await vi.waitFor(() => expect(goto).toHaveBeenCalledWith('/m/n/n-mira'));
		expect(del).not.toHaveBeenCalled();
	});

	it('a failed open deletes nothing', async () => {
		const { el } = await heldCapture('');
		await userEvent.keyboard('{Enter}');
		vi.spyOn(notes, 'create').mockRejectedValue(new Error('offline'));
		const del = vi.spyOn(notes, 'delete').mockResolvedValue();
		(await vi.waitUntil(() => el.querySelector<HTMLButtonElement>('.taken .held'))).click();
		await new Promise((r) => setTimeout(r, 20));
		expect(del).not.toHaveBeenCalled();
		expect(goto).not.toHaveBeenCalled();
	});
});
