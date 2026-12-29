import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';
import { notice } from '$lib/app/notice.svelte';
import { notes } from '$lib/notes/store.svelte';
import { TITLE_CHARS_NOTICE } from '$lib/notes/title';
import type { Note } from '$lib/notes/types';

import Palette from '$lib/components/Palette.svelte';

vi.mock('$lib/notes/recorded', () => ({ recordedOn: async () => false }));

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

/** The space before an owner's handle is a no-break space. */
const rows = () =>
	[...target!.querySelectorAll('.pr')].map((r) => r.textContent!.replace(/\s+/g, ' ').trim());

function open(): HTMLInputElement {
	notes.all = [];
	notes.loaded = true;
	app.overlay = 'palette';
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Palette, { target });
	flushSync();
	const input = target.querySelector('input')!;
	input.focus();
	return input;
}

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	app.overlay = null;
	notice.clear();
});

describe('the open palette', () => {
	it.each(['f', 'k', ','])("keeps Ctrl+%s from the browser's own shortcut off a Mac", (key) => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		const e = new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true });
		open().dispatchEvent(e);
		expect(e.defaultPrevented).toBe(true);
		expect(app.overlay).toBe('palette');
	});
});

describe('the palette query, which is also a title', () => {
	// userEvent reads `[` as the start of a key descriptor, so `[[` types one literal `[`.
	it.each(['[[', ']', '|'])('drops %s as it is typed and says so', async (typed) => {
		const input = open();
		await userEvent.keyboard(`moss${typed}`);
		expect(input.value).toBe('moss');
		expect(notice.text).toBe(TITLE_CHARS_NOTICE);
	});

	it('says nothing when nothing was dropped', async () => {
		const input = open();
		await userEvent.keyboard('moss');
		expect(input.value).toBe('moss');
		expect(notice.text).toBeNull();
	});

	it('says it once per input event, not once per character', async () => {
		const input = open();
		const flash = vi.spyOn(notice, 'flash');
		input.value = '[moss|lichen]';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
		await vi.waitFor(() => expect(input.value).toBe('mosslichen'));
		expect(flash).toHaveBeenCalledTimes(1);
		flash.mockRestore();
	});

	it('says it inside the palette, where the typing is', async () => {
		open();
		await userEvent.keyboard('moss|');
		expect(target!.querySelector('#palette .notice')!.textContent).toBe(TITLE_CHARS_NOTICE);
	});

	it('leaves the caret where the dropped character was typed', async () => {
		const input = open();
		await userEvent.keyboard('moss lichen');
		input.setSelectionRange(4, 4);
		await userEvent.keyboard(']');
		expect(input.value).toBe('moss lichen');
		expect(input.selectionStart).toBe(4);
	});

	it('closes the gap a dropped character leaves, so no near-duplicate is made', async () => {
		const input = open();
		input.value = 'moss | lichen';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await vi.waitFor(() => expect(input.value).toBe('moss lichen'));
		expect(notice.text).toBe(TITLE_CHARS_NOTICE);
	});

	it('opens blank, whatever was flashed before it', () => {
		notice.flash("couldn't create note");
		open();
		expect(notice.text).toBeNull();
		expect(target!.querySelector('#palette .notice')).toBeNull();
	});

	it('offers the create row the clean title, so the note is made with it', async () => {
		const input = open();
		await userEvent.keyboard('a [[title');
		expect(input.value).toBe('a title');
		expect(target!.querySelector('.pr')!.textContent).toContain('a title');
	});
});

describe('a title typed with a trailing space', () => {
	it('still finds the note', async () => {
		const input = open();
		notes.all = [
			{
				id: 'n1',
				title: 'mossy',
				body: '',
				tags: [],
				created_at: '2026-01-01T00:00:00Z',
				updated_at: '2026-01-01T00:00:00Z'
			}
		];
		input.focus();
		await userEvent.keyboard('mossy ');
		const rows = [...target!.querySelectorAll('.pr')].map((r) => r.textContent!.trim());
		expect(rows[0]).toBe('mossy');
	});
});

describe('a draft in the results', () => {
	it('grays its label, and only its', async () => {
		const input = open();
		const row = (id: string, titled: boolean) => ({
			id,
			title: `moss ${id}`,
			titled,
			body: '',
			tags: [],
			created_at: '2026-01-01T00:00:00Z',
			updated_at: '2026-01-01T00:00:00Z'
		});
		notes.all = [row('draft', false), row('titled', true)];
		input.focus();
		await userEvent.keyboard('moss');
		const rows = [...target!.querySelectorAll('.pr')];
		const gray = (label: string) =>
			rows.find((r) => r.textContent!.trim() === label)!.classList.contains('draft-label');
		expect(gray('moss draft')).toBe(true);
		expect(gray('moss titled')).toBe(false);
	});
});

describe('a click outside the palette', () => {
	it('closes it, and one inside does not', () => {
		open();
		target!
			.querySelector('#palette')!
			.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		expect(app.overlay).toBe('palette');
		document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		expect(app.overlay).toBeNull();
	});
});

describe('the search row', () => {
	it('closes the list of titles and hands the text to a query pane', async () => {
		const input = open();
		app.panes = [];
		await userEvent.keyboard('lichen');
		const rows = [...target!.querySelectorAll('.pr')].map((r) => r.textContent!.trim());
		expect(rows.at(-1)).toBe('lichen search all notes ↵');
		await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
		expect(input.isConnected).toBe(false);
		expect(app.panes).toMatchObject([{ type: 'query', q: 'lichen' }]);
	});
});

describe('a page someone else holds', () => {
	const stub = { id: 'tp', title: 'Tidepools', owner: 'u-mira', to: [] };
	const found = {
		id: 'tp',
		owner: 'u-mira',
		title: 'Tidepools',
		body: 'anemones',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z'
	};
	afterEach(() => vi.restoreAllMocks());

	it('only shows as an open row for its exact title, and opens through the title-only create', async () => {
		vi.spyOn(notes, 'stubByTitle').mockImplementation((t) =>
			t.toLowerCase() === 'tidepools' ? stub : undefined
		);
		const create = vi.spyOn(notes, 'create').mockImplementation(async () => {
			notes.insertLocal(found);
			return found;
		});
		const edit = vi.spyOn(app, 'editBlock');
		prefs.set('vim', 'off');
		open();
		app.panes = [];
		await userEvent.keyboard('tidepool');
		expect(rows()[0]).toBe('tidepool create ↵');
		await userEvent.keyboard('s');
		expect(rows()).toEqual([
			'Tidepools open ↵',
			'tidepools create private ↵',
			'tidepools search all notes ↵'
		]);
		await userEvent.keyboard('{Enter}');
		expect(create).toHaveBeenCalledWith({ title: 'tidepools' });
		await vi.waitFor(() => expect(app.panes).toMatchObject([{ type: 'note', id: 'tp' }]));
		// a page with writing in it opens to read, not to edit
		expect(edit).not.toHaveBeenCalled();

		app.overlay = 'palette';
		flushSync();
		target!.querySelector('input')!.focus();
		await userEvent.keyboard('tide');
		expect(rows()[0]).toBe('Tidepools');
	});
});

describe('create private', () => {
	const diary = (over: Partial<Note> = {}): Note => ({
		id: 'd1',
		owner: 'u-dev',
		title: 'Diary',
		body: 'slept badly',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z',
		...over
	});

	async function ask(all: Note[]) {
		open();
		notes.me = 'u-dev';
		notes.all = all;
		app.panes = [];
		await userEvent.keyboard('diary');
	}

	afterEach(() => {
		notes.me = null;
		vi.restoreAllMocks();
	});

	it('follows create for a title nothing has', async () => {
		await ask([]);
		expect(rows()).toEqual([
			'diary create ↵',
			'diary create private ↵',
			'diary search all notes ↵'
		]);
	});

	it('follows the row of a public note that has the title, with no create', async () => {
		await ask([diary({ owner: 'u-mira' })]);
		expect(rows()).toEqual(['Diary', 'diary create private ↵', 'diary search all notes ↵']);
	});

	it('shows beside a private note someone shared, with no create', async () => {
		await ask([diary({ owner: 'u-mira', private: true, shared: true })]);
		expect(rows()).toEqual(['Diary', 'diary create private ↵', 'diary search all notes ↵']);
	});

	it('goes once the viewer owns a private note of the title', async () => {
		await ask([diary({ private: true })]);
		expect(rows()).toEqual(['Diary', 'diary search all notes ↵']);
	});

	it('shows for a draft’s label, which is no title', async () => {
		await ask([diary({ private: true, titled: false })]);
		expect(rows()).toEqual([
			'Diary',
			'diary create ↵',
			'diary create private ↵',
			'diary search all notes ↵'
		]);
	});

	it('sends `private: true` and opens the note, and each row under the hits answers Enter', async () => {
		const made = diary({ id: 'made', body: '', private: true });
		const create = vi.spyOn(notes, 'create').mockResolvedValue(made);
		await ask([diary({ id: 'pub', owner: 'u-mira' })]);
		await userEvent.keyboard('{ArrowDown}{Enter}');
		await vi.waitFor(() => expect(create).toHaveBeenCalledWith({ title: 'diary', private: true }));
		await vi.waitFor(() => expect(app.panes).toMatchObject([{ type: 'note', id: 'made' }]));

		app.overlay = 'palette';
		flushSync();
		target!.querySelector('input')!.focus();
		await userEvent.keyboard('diary{ArrowDown}{ArrowDown}{Enter}');
		expect(create).toHaveBeenCalledTimes(1);
		expect(app.panes).toMatchObject([{ type: 'note' }, { type: 'query', q: 'diary' }]);
	});
});

describe('two rows with one title', () => {
	const journal = (id: string, over: Partial<Note> = {}): Note => ({
		id,
		owner: 'u-dev',
		title: 'Journal',
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-01T00:00:00Z',
		...over
	});

	function known() {
		notes.me = 'u-dev';
		vi.spyOn(notes, 'person').mockImplementation((id) =>
			id === 'u-mira' ? { id, handle: 'mira', hue: 330 } : undefined
		);
	}

	afterEach(() => {
		notes.me = null;
		vi.restoreAllMocks();
	});

	it('show the owner of a note someone else owns, and of no other', async () => {
		open();
		known();
		notes.all = [
			journal('mine', { private: true }),
			journal('hers', { owner: 'u-mira', title: 'journal' }),
			journal('walk', { owner: 'u-mira', title: 'Journal of a walk' })
		];
		await userEvent.keyboard('journal');
		expect(rows()).toEqual([
			'Journal',
			'journal mira',
			'Journal of a walk',
			'journal search all notes ↵'
		]);
		expect(target!.querySelector('.pr .who.author-ink')!.textContent).toBe('mira');
	});

	it('show the owner on the open row of a page the viewer has not found', async () => {
		vi.spyOn(notes, 'stubByTitle').mockImplementation((t) =>
			t.toLowerCase() === 'journal'
				? { id: 'hers', title: 'Journal', owner: 'u-mira', to: [] }
				: undefined
		);
		open();
		known();
		notes.all = [journal('mine', { private: true })];
		await userEvent.keyboard('journal');
		expect(rows()).toEqual(['Journal', 'Journal mira open ↵', 'journal search all notes ↵']);
	});
});

describe('a note made from the palette, modeless', () => {
	it('opens with the editor in its blank body', async () => {
		const input = open();
		prefs.set('vim', 'off');
		const made = { id: 'n9', title: 'fresh', body: '', tags: [], created_at: '', updated_at: '' };
		const create = vi.spyOn(notes, 'create').mockImplementation(async () => {
			notes.all = [made];
			return made;
		});
		const edit = vi.spyOn(app, 'editBlock');
		input.focus();
		await userEvent.keyboard('fresh{Enter}');
		await vi.waitFor(() => expect(edit).toHaveBeenCalled());
		expect(edit.mock.calls[0]!.slice(1)).toEqual([0, 0]);
		expect(app.mode).toBe('insert');
		app.exitEditor(null);
		create.mockRestore();
		edit.mockRestore();
	});
});
