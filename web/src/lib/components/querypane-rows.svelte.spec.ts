import { flushSync, mount, unmount } from 'svelte';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { handleKeydown } from '$lib/app/keys';
import { LIST_DIAL, PREF_DEFAULTS, SERIFS, UI_DIAL, prefs } from '$lib/app/prefs.svelte';
import { app, type QueryPaneState } from '$lib/app/state.svelte';
import { age } from '$lib/notes/age';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { swapped } from '$lib/notes/word-index-testing';

import QueryPane from './QueryPane.svelte';

import '$lib/styles/tokens.css';

vi.mock('$lib/notes/age', async (actual) => {
	const m = await actual<typeof import('$lib/notes/age')>();
	return { ...m, age: vi.fn(m.age) };
});

const corpus: Note[] = Array.from({ length: 40 }, (_, i) => ({
	id: `n${i}`,
	title: `note ${i}`,
	body: `body ${i}`,
	tags: [],
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: `2026-01-01T00:${String(59 - i).padStart(2, '0')}:00.000Z`,
	titled: i % 4 !== 3
}));

let mounted: Record<string, unknown> | null = null;
let host: HTMLElement | null = null;

async function open(pane: QueryPaneState, all = corpus) {
	notes.all = all;
	await swapped(notes);
	app.panes = [pane];
	app.focus = 0;
	host = document.createElement('div');
	document.body.append(host);
	mounted = mount(QueryPane, { target: host, props: { pane: app.panes[0] as QueryPaneState } });
	flushSync();
}

const row = (snippet: string) =>
	[...host!.querySelectorAll('.row')].find(
		(r) => r.querySelector('.l2')?.textContent === snippet
	) ?? null;
const drafts = () => [...host!.querySelectorAll('.row .t.draft-label')].map((t) => t.textContent);

// from the first mount on, so the clock's minute poll runs on fake time
beforeAll(() => vi.useFakeTimers({ now: new Date(2026, 0, 2, 12, 0) }));
afterAll(() => vi.useRealTimers());

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	host?.remove();
	app.panes = [];
	notes.me = null;
	vi.restoreAllMocks();
});

describe('a query pane with no rows', () => {
	it.each([
		['', [], 'Press Ctrl+K to write your first note.'],
		['tag:nosuchtag', corpus, 'No notes match.']
	])('says what to do next, for the query %j', async (q, all, line) => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		await open({ type: 'query', q, cur: 0 }, all);
		expect(host!.querySelector('.empty')?.textContent).toBe(line);
	});
});

describe('the query field with Vim keys off', () => {
	it('gives ⌘K to the palette, and keeps the query typed', async () => {
		prefs.set('vim', 'off');
		window.addEventListener('keydown', handleKeydown);
		try {
			await open({ type: 'query', q: '', cur: 0 });
			app.editQuery(app.panes[0] as QueryPaneState);
			flushSync();
			const field = host!.querySelector<HTMLInputElement>('input.q')!;
			field.value = 'body 3';
			field.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true })
			);
			flushSync();
			expect(app.overlay).toBe('palette');
			expect(app.mode).toBe('reader');
			expect((app.panes[0] as QueryPaneState).q).toBe('body 3');
		} finally {
			window.removeEventListener('keydown', handleKeydown);
			app.overlay = null;
		}
	});
});

describe('a query pane row', () => {
	it('sets its title in the face that List font names', async () => {
		const face = () => getComputedStyle(host!.querySelector('.row .t')!).fontFamily;
		try {
			prefs.set('listTitles', 'sans');
			await open({ type: 'query', q: '', cur: 0 });
			expect(face()).toContain('IBM Plex Sans');
			prefs.set('listTitles', 'serif');
			expect(face()).toContain('Source Serif 4');
			prefs.set('listTitles', SERIFS[1]![1]);
			expect(face()).toContain('Junicode');
		} finally {
			prefs.set('listTitles', PREF_DEFAULTS.listTitles);
		}
	});

	it('sizes all its text by List size, and not by Interface size', async () => {
		const sizes = () =>
			['.t', '.age', '.l2'].map((part) =>
				parseFloat(getComputedStyle(host!.querySelector(`.row ${part}`)!).fontSize)
			);
		try {
			await open({ type: 'query', q: '', cur: 0 });
			const before = sizes();
			prefs.set('uiSize', UI_DIAL.scales[0]!);
			expect(sizes()).toEqual(before);
			prefs.set('listSize', LIST_DIAL.scales[0]!);
			sizes().forEach((px, i) => expect(px).toBeLessThan(before[i]!));
		} finally {
			prefs.set('uiSize', PREF_DEFAULTS.uiSize);
			prefs.set('listSize', PREF_DEFAULTS.listSize);
		}
	});

	it("marks a draft's title, and follows the draft being titled", async () => {
		await open({ type: 'query', q: '', cur: 0 });
		expect(drafts()).toEqual(Array.from({ length: 10 }, (_, k) => `note ${4 * k + 3}`));
		notes.patchMeta('n3', { title: 'given', titled: true }, 'copy');
		flushSync();
		expect(drafts()).toHaveLength(9);
		expect(row('body 3')!.querySelector('.t')!.textContent).toBe('given');
	});

	it("marks a draft's title in a pane with free text too", async () => {
		await open({ type: 'query', q: '"body 3"', cur: 0 });
		expect(host!.querySelectorAll('.row')).toHaveLength(1);
		expect(drafts()).toEqual(['note 3']);
	});

	it.each(['', 'body'])('only re-renders the row whose note an edit changed, for %j', async (q) => {
		await open({ type: 'query', q, cur: 0 });
		expect(host!.querySelectorAll('.row')).toHaveLength(40);
		const isDraft = vi.spyOn(notes, 'isDraft');
		vi.mocked(age).mockClear();
		notes.patchLocal('n7', 'body 7, edited by a peer', 'copy');
		flushSync();
		expect(row('body 7, edited by a peer')).not.toBeNull();
		expect(vi.mocked(age)).toHaveBeenCalledTimes(1);
		expect(isDraft).not.toHaveBeenCalled();

		vi.mocked(age).mockClear();
		notes.patchLocal('n0', 'body 0, typed here', 'edit');
		flushSync();
		expect(row('body 0, typed here')).not.toBeNull();
		expect(vi.mocked(age)).toHaveBeenCalledTimes(1);
		expect(isDraft).not.toHaveBeenCalled();
		expect(host!.querySelectorAll('.row')).toHaveLength(40);
	});

	describe('of a note someone else owns', () => {
		const journal: Note = { ...corpus[0]!, id: 'mine', owner: 'u-dev', title: 'Journal' };
		const shared: Note[] = [
			{ ...journal, body: 'mine', private: true },
			{ ...corpus[1]!, id: 'hers', owner: 'u-mira', title: 'journal', body: 'hers' },
			{ ...corpus[2]!, id: 'tides', owner: 'u-mira', title: 'Tidepools', body: 'tides' }
		];
		const who = (snippet: string) => row(snippet)!.querySelector('.age .who.author-ink');

		async function openShared(pane: QueryPaneState) {
			notes.me = 'u-dev';
			vi.spyOn(notes, 'person').mockImplementation((id) =>
				id === 'u-mira' ? { id, handle: 'mira', hue: 330 } : undefined
			);
			await open(pane, shared);
		}

		it('shows the owner before the age where another row has its title, in any case', async () => {
			await openShared({ type: 'query', q: '', cur: 0 });
			expect(who('hers')!.textContent).toBe('mira');
			expect(row('hers')!.querySelector('.age')!.textContent).toMatch(/^mira\s\S+$/);
			expect(who('mine')).toBeNull();
			expect(who('tides')).toBeNull();
		});

		it('shows it in a pane with free text too', async () => {
			await openShared({ type: 'query', q: 'journal', cur: 0 });
			expect(who('hers')!.textContent).toBe('mira');
			expect(who('mine')).toBeNull();
			expect(row('tides')).toBeNull();
		});

		it('only draws the rows whose owner shows or goes when a title changes', async () => {
			await openShared({ type: 'query', q: '', cur: 0 });
			vi.mocked(age).mockClear();
			notes.patchLocal('tides', 'tides, edited by a peer', 'copy');
			flushSync();
			expect(vi.mocked(age)).toHaveBeenCalledTimes(1);
			expect(who('hers')).not.toBeNull();

			vi.mocked(age).mockClear();
			notes.patchMeta('mine', { title: 'Diary' }, 'copy');
			flushSync();
			expect(who('hers')).toBeNull();
			expect(vi.mocked(age)).toHaveBeenCalledTimes(2);
		});
	});

	it("moves a row's age on at local midnight, with nothing written", async () => {
		vi.setSystemTime(new Date(2026, 0, 1, 23, 50));
		const late = { ...corpus[0]!, updated_at: new Date(2026, 0, 1, 23, 40).toISOString() };
		await open({ type: 'query', q: '', cur: 0 }, [late]);
		const shown = () => host!.querySelector('.row .age')!.textContent;
		expect(shown()).toBe('23:40');
		vi.advanceTimersByTime(20 * 60_000);
		flushSync();
		expect(shown()).toBe('1d');
	});
});
