import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	LIST_DIAL,
	PREF_DEFAULTS,
	SERIFS,
	TITLE_DIAL,
	UI_DIAL,
	prefs
} from '$lib/app/prefs.svelte';
import { search } from '$lib/mobile/search.svelte';
import { age } from '$lib/notes/age';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { swapped } from '$lib/notes/word-index-testing';

import Page from './+page.svelte';

import '$lib/styles/tokens.css';

const nav = vi.hoisted(() => ({ url: new URL('http://phone/m/notes') }));
vi.mock('$app/state', () => ({ page: nav }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$lib/notes/age', async (actual) => {
	const m = await actual<typeof import('$lib/notes/age')>();
	return { ...m, age: vi.fn(m.age) };
});

function note(id: string, title: string, tags: string[], body: string, day: string): Note {
	return {
		id,
		title,
		body,
		tags,
		created_at: `2026-08-${day}T00:00:00.000Z`,
		updated_at: `2026-08-${day}T00:00:00.000Z`
	};
}

const CORPUS = [
	note('a', 'Piranesi', ['books'], 'the House is valuable', '01'),
	note('b', 'Notes on piranesi', ['work'], 'a different tag', '02'),
	note('c', 'Reading list', ['books'], 'piranesi again', '03'),
	note('d', 'The Glass Hotel', ['books'], 'ghosts as accounting errors', '04')
] as const;

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

const open = (q: string, f?: string) => render(q, f, true);
const rest = (f?: string) => render('', f, false);

async function render(q: string, f: string | undefined, bar: boolean) {
	notes.all = [...CORPUS];
	await swapped(notes);
	notes.loaded = true;
	notes.error = null;
	nav.url = new URL(`http://phone/m/notes${f ? `?f=${f}` : ''}`);
	if (bar) search.show();
	search.q = q;
	target = document.createElement('div');
	document.body.append(target);
	app = mount(Page, { target });
	flushSync();
}

function titles(): string[] {
	return [...target!.querySelectorAll('li a .t')].map((el) => el.textContent);
}

function type(q: string): string[] {
	search.q = q;
	flushSync();
	return titles();
}

const snippet = (title: string) =>
	[...target!.querySelectorAll('li a')]
		.find((a) => a.querySelector('.t')!.textContent === title)
		?.querySelector('.l2')?.textContent;

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	search.hide();
	notes.me = null;
	vi.restoreAllMocks();
});

describe('a row of the phone list', () => {
	it('sets its title in the face that List font names', async () => {
		const face = () => getComputedStyle(target!.querySelector('li a .t')!).fontFamily;
		try {
			prefs.set('listTitles', 'serif');
			await rest();
			expect(face()).toContain('Source Serif 4');
			prefs.set('listTitles', 'sans');
			expect(face()).toContain('IBM Plex Sans');
			prefs.set('listTitles', SERIFS[1]![1]);
			expect(face()).toContain('Junicode');
		} finally {
			prefs.set('listTitles', PREF_DEFAULTS.listTitles);
		}
	});

	it('sizes its title by List size, and not by Title size or Interface size', async () => {
		const size = () => parseFloat(getComputedStyle(target!.querySelector('li a .t')!).fontSize);
		try {
			await rest();
			const before = size();
			prefs.set('titleSize', TITLE_DIAL.scales.at(-1)!);
			prefs.set('uiSize', UI_DIAL.scales[0]!);
			expect(size()).toBe(before);
			prefs.set('listSize', LIST_DIAL.scales[0]!);
			expect(size()).toBeLessThan(before);
		} finally {
			for (const key of ['titleSize', 'uiSize', 'listSize'] as const)
				prefs.set(key, PREF_DEFAULTS[key]);
		}
	});
});

describe('the tag row of the phone list', () => {
	const chips = () =>
		[...target!.querySelectorAll('header .chip')].map((el) => el.textContent.trim());
	const header = () => getComputedStyle(target!.querySelector('header')!);

	it('has one chip for each tag, and no chip that is not a tag', async () => {
		await rest();
		expect(chips()).toEqual(['books', 'work']);
	});

	it('only keeps the status bar inset on a header with no chip', async () => {
		await rest();
		target!.style.setProperty('--safe-top', '20px');
		expect(header().borderBottomWidth).toBe('1px');
		notes.all = CORPUS.map((n) => ({ ...n, tags: [] }));
		flushSync();
		expect(chips()).toEqual([]);
		expect(header().borderBottomWidth).toBe('0px');
		expect(header().paddingTop).toBe('20px');
		expect(header().paddingBottom).toBe('0px');
	});

	it('has no chip and no rule under an open search bar', async () => {
		await open('');
		expect(chips()).toEqual([]);
		expect(header().borderBottomWidth).toBe('0px');
	});
});

describe('the empty list', () => {
	const line = () => target!.querySelector('li.empty')?.textContent.trim();

	it('says that no notes match, and how to start when no note exists', async () => {
		await rest('nosuchtag');
		expect(line()).toBe('No notes match.');
		notes.all = [];
		flushSync();
		expect(line()).toBe('Tap new note to write your first note.');
	});

	it('says how to start under an open search bar too, whatever the filter', async () => {
		await open('', 'work');
		notes.all = [];
		flushSync();
		expect(line()).toBe('Tap new note to write your first note.');
	});
});

describe('the list under an open search bar', () => {
	it('answers a tag run', async () => {
		await open('tag:books');
		expect(titles()).toEqual(['The Glass Hotel', 'Reading list', 'Piranesi']);
	});

	it('answers free text on each keystroke, with no timer and no request', async () => {
		const fetched = vi.spyOn(globalThis, 'fetch');
		await open('');
		vi.useFakeTimers();
		// a title matches letters from inside its words, and a body only a whole word
		expect(type('p')).toEqual(['Piranesi', 'Notes on piranesi']);
		expect(type('piranes')).toEqual(['Piranesi', 'Notes on piranesi']);
		expect(type('piranesi')).toEqual(['Piranesi', 'Notes on piranesi', 'Reading list']);
		expect(type('piranesi again')).toEqual(['Reading list']);
		expect(type('again piranesi')).toEqual(['Reading list']);
		expect(type('iran')).toEqual(['Piranesi', 'Notes on piranesi']);
		expect(type('zzz')).toEqual([]);
		expect(target!.querySelector('li.empty')!.textContent.trim()).toBe('No notes match.');
		vi.useRealTimers();
		expect(fetched).not.toHaveBeenCalled();
	});

	it('narrows the hits of the text to the run', async () => {
		await open('tag:books piranesi');
		expect(titles()).toEqual(['Piranesi', 'Reading list']);
	});

	it('shows the body around the query word, and its first line with no text', async () => {
		await open('piranesi');
		notes.patchLocal('c', 'x'.repeat(40) + '\n\npiranesi again', 'copy');
		flushSync();
		expect(snippet('Reading list')).toBe('…' + 'x'.repeat(19) + ' piranesi again');
		// a hit by its title alone shows the start of its body
		expect(type('reading')).toEqual(['Reading list']);
		expect(snippet('Reading list')).toBe('x'.repeat(40) + ' piranesi again');
		type('');
		expect(snippet('Reading list')).toBe('x'.repeat(40));
		notes.patchLocal('c', '# To *read*\n\n- [ ] [[Piranesi]]', 'copy');
		flushSync();
		expect(snippet('Reading list')).toBe('To read');
	});

	it('follows a write to the corpus at once', async () => {
		await open('piranesi');
		notes.insertLocal(note('e', 'Later', [], 'piranesi once more', '05'));
		flushSync();
		expect(titles()).toEqual(['Piranesi', 'Notes on piranesi', 'Later', 'Reading list']);
		notes.patchLocal('e', 'nothing', 'edit');
		flushSync();
		expect(titles()).toEqual(['Piranesi', 'Notes on piranesi', 'Reading list']);
	});

	it('only draws again the row whose note an edit changed, under free text too', async () => {
		await open('piranesi');
		vi.mocked(age).mockClear();
		notes.patchLocal('c', 'piranesi, edited by a peer', 'copy');
		flushSync();
		expect(snippet('Reading list')).toBe('piranesi, edited by a peer');
		expect(vi.mocked(age)).toHaveBeenCalledTimes(1);
	});

	it('leaves the resting filter inert: the query string is the whole filter', async () => {
		await open('', 'work');
		expect(titles()).toHaveLength(CORPUS.length);
	});
});

describe('the list at rest', () => {
	it('obeys the `?f` filter the search session left untouched', async () => {
		await rest('work');
		expect(titles()).toEqual(['Notes on piranesi']);
	});

	it('shows every note for `?f=-`, which no tag is', async () => {
		await rest('-');
		expect(titles()).toHaveLength(CORPUS.length);
	});

	it('shows the owner before the age where another row has its title, in any case', async () => {
		vi.spyOn(notes, 'person').mockImplementation((id) =>
			id === 'u-mira' ? { id, handle: 'mira', hue: 330 } : undefined
		);
		await rest();
		notes.me = 'u-dev';
		notes.all = [
			{ ...CORPUS[0], owner: 'u-dev', private: true },
			{ ...CORPUS[1], owner: 'u-mira', title: 'piranesi' },
			{ ...CORPUS[2], owner: 'u-mira' }
		];
		flushSync();
		const ages = [...target!.querySelectorAll('li a .age')];
		expect(titles()).toEqual(['Reading list', 'piranesi', 'Piranesi']);
		expect(ages.map((el) => el.querySelector('.who.author-ink')?.textContent)).toEqual([
			undefined,
			'mira',
			undefined
		]);
		expect(ages[1]!.textContent).toMatch(/^mira\s\S+$/);
	});

	it('only re-renders the row whose note an edit changed', async () => {
		await rest();
		const isDraft = vi.spyOn(notes, 'isDraft');
		vi.mocked(age).mockClear();
		notes.patchLocal('b', 'edited by a peer', 'copy');
		flushSync();
		expect(vi.mocked(age)).toHaveBeenCalledTimes(1);
		expect(isDraft).not.toHaveBeenCalled();
		notes.patchMeta('b', { titled: false }, 'copy');
		flushSync();
		expect(target!.querySelectorAll('.t.draft-label')).toHaveLength(1);
	});
});

describe('a corpus that failed to load', () => {
	async function fail() {
		await render('', undefined, false);
		notes.all = [];
		notes.loaded = false;
		notes.error = '502 Bad Gateway';
		flushSync();
	}

	afterEach(() => {
		notes.error = null;
	});

	it('keeps the list and its filter rail, and says so where the rows would be', async () => {
		await fail();
		const alert = target!.querySelector('.list ul [role="alert"]');
		expect(target!.querySelector('.list header')).not.toBeNull();
		expect(alert?.querySelector('p')?.textContent).toBe("couldn't load your notes");
		expect(alert?.querySelector('code')?.textContent).toBe('502 Bad Gateway');
	});

	it('still says so over captures adopted since', async () => {
		await fail();
		notes.insertLocal(CORPUS[0]);
		flushSync();
		expect(titles()).toEqual(['Piranesi']);
		expect(target!.querySelector('.list ul [role="alert"]')).not.toBeNull();
	});

	it('retries the load', async () => {
		const load = vi.spyOn(notes, 'load').mockResolvedValue();
		await fail();
		target!.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
		expect(load).toHaveBeenCalledTimes(1);
	});
});
