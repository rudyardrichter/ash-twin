import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildIndex, emptyIndex, patchIndex, place, prependIndex, settleLinks } from './links';
import { wikilinkTitles } from './md';
import type { Note } from './types';

vi.mock('./md', async (importOriginal) => {
	const md = await importOriginal<typeof import('./md')>();
	return { ...md, wikilinkTitles: vi.fn(md.wikilinkTitles) };
});
const parses = vi.mocked(wikilinkTitles);

function note(id: string, over: Partial<Note> = {}): Note {
	return {
		id,
		title: id,
		body: '',
		tags: [],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-01T00:00:00.000Z',
		...over
	};
}

const set = (s: Set<string> | undefined) => [...(s ?? [])];

describe('buildIndex', () => {
	beforeEach(() => {
		parses.mockClear();
	});

	it("keys every map by id and doesn't read a body", () => {
		const a = note('a', { title: 'Alpha', body: 'see [[Beta]] and [[beta]]' });
		const b = note('b', { title: 'Beta' });
		const dup = note('dup', { title: 'ALPHA' });
		const all = [a, b, dup];
		const idx = buildIndex(all, emptyIndex());

		expect(set(idx.byTitle.get('alpha'))).toEqual(['a', 'dup']);
		expect(place(idx, all, 'dup')).toBe(2);
		expect(parses.mock.calls).toEqual([]);
		expect(idx.sources.size).toBe(0);

		settleLinks(idx);
		expect(set(idx.sources.get('beta'))).toEqual(['a']);
		expect(idx.sources.get('alpha')).toBeUndefined();
	});

	it('reuses a reading for the same object, an equal body, and a moved title', () => {
		const a = note('a', { title: 'A', body: 'see [[B]]' });
		const b = note('b', { body: 'no links' });
		const first = buildIndex([a, b], emptyIndex());
		settleLinks(first);
		parses.mockClear();

		const same = buildIndex([a, b], first);
		expect(same.readings.get('a')).toBe(first.readings.get('a'));

		const refetched = { ...a };
		const equal = buildIndex([refetched, b], same);
		expect(equal.readings.get('a')).toBe(first.readings.get('a'));
		expect(equal.readings.get('a')?.note).toBe(refetched);

		const renamed = buildIndex([{ ...a, title: 'Moved' }, b], equal);
		settleLinks(renamed);
		expect(renamed.byTitle.get('moved')).toEqual(new Set(['a']));
		expect(renamed.byTitle.get('a')).toBeUndefined();
		expect(parses.mock.calls).toEqual([]);
	});

	it('re-reads a body that changed and nothing else', () => {
		const a = note('a', { title: 'A', body: 'see [[B]]' });
		const b = note('b', { title: 'B', body: 'see [[A]]' });
		const first = buildIndex([a, b], emptyIndex());
		settleLinks(first);
		parses.mockClear();

		const next = buildIndex([{ ...a, body: 'see [[A]] now' }, b], first);
		settleLinks(next);

		expect(parses.mock.calls).toEqual([['see [[A]] now']]);
		expect(next.readings.get('b')).toBe(first.readings.get('b'));
		expect(next.sources.get('a')).toEqual(new Set(['a', 'b']));
		expect(next.sources.get('b')).toBeUndefined();
	});

	it('parses no body without a wikilink opener in it', () => {
		const idx = buildIndex([note('a', { body: 'plain [prose] (and brackets)' })], emptyIndex());
		settleLinks(idx);

		expect(parses.mock.calls).toEqual([]);
		expect(idx.readings.get('a')?.titles).toEqual([]);
	});

	it('takes a row with no body at all', () => {
		const rowless = { ...note('a'), body: undefined } as unknown as Note;

		const idx = buildIndex([rowless], emptyIndex());
		settleLinks(idx);

		expect(idx.readings.get('a')?.titles).toEqual([]);
		expect(idx.sources.size).toBe(0);
	});

	it('reports an unreadable body once and reads it again at the next build', () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const deep = note('deep', { body: 'see [[B]]' });
		parses.mockImplementationOnce(() => {
			throw new RangeError('Maximum call stack size exceeded');
		});

		const first = buildIndex([deep], emptyIndex());
		settleLinks(first);
		expect(first.sources.size).toBe(0);
		expect(first.unreadable.has('deep')).toBe(true);
		expect(logged).toHaveBeenCalledOnce();

		const next = buildIndex([deep], first);
		settleLinks(next);
		expect(set(next.sources.get('b'))).toEqual(['deep']);
		expect(next.unreadable.has('deep')).toBe(false);
		logged.mockRestore();
	});
});

describe('patchIndex', () => {
	beforeEach(() => {
		parses.mockClear();
	});

	const corpus = () => [
		note('a', { title: 'A', body: 'see [[B]]' }),
		note('b', { title: 'B', body: 'see [[A]]' })
	];

	it('re-reads one note in place and leaves the other reading alone', () => {
		const all = corpus();
		const idx = buildIndex(all, emptyIndex());
		settleLinks(idx);
		const untouched = idx.readings.get('b');
		all[0] = { ...all[0]!, body: 'see [[A]] instead' };
		parses.mockClear();

		expect(patchIndex(idx, all, 'a')).toBe(true);
		expect(idx.sources.get('b')).toBeUndefined();
		settleLinks(idx);

		expect(parses.mock.calls).toEqual([['see [[A]] instead']]);
		expect(idx.readings.get('b')).toBe(untouched);
		expect(idx.sources.get('a')).toEqual(new Set(['a', 'b']));
	});

	it('keeps what it read when only the title moved', () => {
		const all = corpus();
		const idx = buildIndex(all, emptyIndex());
		settleLinks(idx);
		all[0] = { ...all[0]!, title: 'Moved' };
		parses.mockClear();

		expect(patchIndex(idx, all, 'a')).toBe(true);
		settleLinks(idx);

		expect(parses.mock.calls).toEqual([]);
		expect(idx.byTitle.get('moved')).toEqual(new Set(['a']));
		expect(idx.byTitle.get('a')).toBeUndefined();
		expect(idx.sources.get('b')).toEqual(new Set(['a']));
	});

	it('answers false when the corpus moved under it, true when the id is gone', () => {
		const all = corpus();
		const idx = buildIndex(all, emptyIndex());

		expect(patchIndex(idx, [all[1]!, all[0]!], 'a')).toBe(false);
		expect(patchIndex(idx, all, 'never-indexed')).toBe(true);
	});
});

describe('prependIndex', () => {
	beforeEach(() => {
		parses.mockClear();
	});

	const corpus = () => [
		note('a', { title: 'A', body: 'see [[B]]' }),
		note('b', { title: 'B', body: 'see [[A]]' })
	];

	it('takes notes put in front and leaves every reading behind them alone', () => {
		const all = corpus();
		const idx = buildIndex(all, emptyIndex());
		settleLinks(idx);
		const kept = idx.readings.get('a');
		const next = [note('c', { title: 'C', body: 'see [[A]]' }), ...all];
		parses.mockClear();

		expect(prependIndex(idx, next)).toBe(true);
		settleLinks(idx);

		expect(parses.mock.calls).toEqual([['see [[A]]']]);
		expect(idx.readings.get('a')).toBe(kept);
		expect([place(idx, next, 'c'), place(idx, next, 'a'), place(idx, next, 'b')]).toEqual([
			0, 1, 2
		]);
		expect(set(idx.byTitle.get('c'))).toEqual(['c']);
		expect(set(idx.sources.get('a'))).toEqual(['b', 'c']);
	});

	it('answers false when the front holds a note it already has, or the corpus shrank', () => {
		const all = corpus();
		const idx = buildIndex(all, emptyIndex());

		expect(prependIndex(idx, [all[1]!, all[0]!, note('c')])).toBe(false);
		expect(prependIndex(idx, [all[0]!])).toBe(false);
	});
});

describe('the twins of an index', () => {
	const sorted = (s: Set<string>) => [...s].sort();

	it('are the titled notes whose title another titled note has, in any case', () => {
		const all = [
			note('mine', { title: 'Journal' }),
			note('hers', { title: 'journal' }),
			note('label', { title: 'Journal', titled: false }),
			note('lone', { title: 'Tidepools' })
		];
		expect(sorted(buildIndex(all, emptyIndex()).twins)).toEqual(['hers', 'mine']);
	});

	it('follow a rename, a note put in front, and a title that is lost', () => {
		const mine = note('mine', { title: 'Journal' });
		const all = [mine, note('hers', { title: 'Diary' })];
		const idx = buildIndex(all, emptyIndex());
		expect(idx.twins.size).toBe(0);

		all[1] = note('hers', { title: 'JOURNAL' });
		expect(patchIndex(idx, all, 'hers')).toBe(true);
		expect(sorted(idx.twins)).toEqual(['hers', 'mine']);

		const fronted = [note('third', { title: 'journal' }), ...all];
		expect(prependIndex(idx, fronted)).toBe(true);
		expect(sorted(idx.twins)).toEqual(['hers', 'mine', 'third']);

		fronted[1] = { ...mine, title: 'Daybook' };
		expect(patchIndex(idx, fronted, 'mine')).toBe(true);
		expect(sorted(idx.twins)).toEqual(['hers', 'third']);

		fronted[2] = note('hers', { title: 'Journal', titled: false });
		expect(patchIndex(idx, fronted, 'hers')).toBe(true);
		expect(idx.twins.size).toBe(0);
	});

	it('are none after the build that follows a delete', () => {
		const all = [note('mine', { title: 'Journal' }), note('hers', { title: 'Journal' })];
		const idx = buildIndex(all, emptyIndex());
		expect(buildIndex([all[0]!], idx).twins.size).toBe(0);
	});
});
