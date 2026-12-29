import { describe, expect, it } from 'vitest';

import type { Note } from '$lib/notes/types';

import {
	inCodeSpan,
	linkInsert,
	linkQuery,
	linkTargets,
	matchTitle,
	offersNew,
	rankTargets
} from './link-complete';

describe('linkQuery', () => {
	const query = (before: string, after: string) => linkQuery(before, after)?.query ?? null;

	it('is the title typed so far in an unclosed pair, and nothing for the pair alone', () => {
		expect(linkQuery('see [[qu', '')).toEqual({ typed: 'qu', query: 'qu' });
		expect(query('see [[', '')).toBeNull();
		expect(query('see [[', ']] now')).toBeNull();
		expect(query('see [[a]] and [[b', '')).toBe('b');
		expect(query('see [[a]]', '')).toBeNull();
		expect(query('see [[a|al', '')).toBeNull();
		expect(query('plain', '')).toBeNull();
	});

	it('ranks an empty title by the alias after the caret, and only replaces the title', () => {
		expect(linkQuery('see [[', '|the probe]] now')).toEqual({ typed: '', query: 'the probe' });
		expect(linkQuery('see [[', '|]] now')).toEqual({ typed: '', query: '' });
	});

	it('ranks a typed title by the title, not the alias', () => {
		expect(linkQuery('see [[ol', '|harbor]] now')).toEqual({ typed: 'ol', query: 'ol' });
	});
});

describe('inCodeSpan', () => {
	it('is a closed span around the caret, and nothing else', () => {
		expect(inCodeSpan('see `[[qu', '` here')).toBe(true);
		expect(inCodeSpan('see `[[qu', ' here')).toBe(false);
		expect(inCodeSpan('see `x` [[qu', '` here')).toBe(false);
		expect(inCodeSpan('see [[qu', '')).toBe(false);
	});
});

describe('linkInsert', () => {
	it('closes the pair when nothing does, and keeps a tail that does', () => {
		expect(linkInsert(' after', 'T')).toEqual({ back: 0, drop: 0, insert: 'T]]' });
		expect(linkInsert('ick]] after', 'T')).toEqual({ back: 0, drop: 5, insert: 'T]]' });
		expect(linkInsert('ick|alias]] after', 'T')).toEqual({ back: 0, drop: 3, insert: 'T' });
		expect(linkInsert('| cell | row', 'T')).toEqual({ back: 0, drop: 0, insert: 'T]]' });
	});

	it('makes a new title that is a URL a web link of the alias after it', () => {
		const url = 'https://example.com';
		expect(linkInsert('|the probe]] now', url, true)).toEqual({
			back: 2,
			drop: 12,
			insert: '[the probe](https://example.com)'
		});
		expect(linkInsert(' now', url, true)).toEqual({ back: 0, drop: 0, insert: `${url}]]` });
		expect(linkInsert(']] now', url, true)).toEqual({ back: 0, drop: 2, insert: `${url}]]` });
		expect(linkInsert('|the probe]] now', url)).toEqual({ back: 0, drop: 0, insert: url });
		expect(linkInsert('|the probe]] now', 'Gabbro', true)).toEqual({
			back: 0,
			drop: 0,
			insert: 'Gabbro'
		});
	});

	it('drops an alias that is exactly the title, and keeps one that differs in case', () => {
		expect(linkInsert('|harbor]] now', 'harbor')).toEqual({ back: 0, drop: 9, insert: 'harbor]]' });
		expect(linkInsert('|harbor]] now', 'harbor', true)).toEqual({
			back: 0,
			drop: 9,
			insert: 'harbor]]'
		});
		expect(linkInsert('bor|harbor]] now', 'harbor')).toEqual({
			back: 0,
			drop: 12,
			insert: 'harbor]]'
		});
		expect(linkInsert('|harbor]] now', 'Harbor')).toEqual({ back: 0, drop: 0, insert: 'Harbor' });
	});

	it('keeps a URL alias as a web link when the URL is taken as a new title', () => {
		const url = 'https://example.com';
		expect(linkInsert(`|${url}]]`, url, true)).toEqual({
			back: 2,
			drop: url.length + 3,
			insert: `[${url}](${url})`
		});
	});
});

describe('matchTitle', () => {
	it('ranks the whole title over a prefix over a word start over a substring over a subsequence', () => {
		const score = (t: string) => matchTitle('qu', t)?.score ?? null;
		expect(score('QU')).toBe(500);
		expect(score('Quick')).toBe(400);
		expect(score('the quick')).toBe(300);
		expect(score('aquatic')).toBe(200);
		expect(score('q and u')).toBe(99);
		expect(score('nothing')).toBeNull();
	});

	it('names the characters it matched', () => {
		expect(matchTitle('qu', 'the quick')?.ranges).toEqual([[4, 6]]);
		expect(matchTitle('qk', 'quick')?.ranges).toEqual([
			[0, 1],
			[4, 5]
		]);
		expect(matchTitle('', 'quick')).toEqual({ score: 0, ranges: [] });
		expect(matchTitle('🌱p', '🌱 plants')?.ranges).toEqual([
			[0, 2],
			[3, 4]
		]);
	});

	// 'İ' lowercases to two code units.
	it('names offsets into the title as written', () => {
		expect(matchTitle('trip', 'İzmir trip')?.ranges).toEqual([[6, 10]]);
	});
});

describe('rankTargets', () => {
	const note = (title: string, updated_at: string): Note => ({
		id: title,
		title,
		body: '',
		tags: [],
		created_at: updated_at,
		updated_at
	});
	const NOW = Date.parse('2026-08-03T12:00:00Z');
	const HOUR_AGO = '2026-08-03T11:00:00Z';
	const LAST_YEAR = '2025-08-03T11:00:00Z';
	const rank = (query: string, notes: Note[], self = '', limit?: number) =>
		rankTargets(query, linkTargets(notes, self, NOW), limit).map((r) => r.target.title);

	it('puts the better match first, recency between equals, and drops the rest', () => {
		const notes = [
			note('aquatic', HOUR_AGO),
			note('quick old', '2026-01-01T00:00:00Z'),
			note('quick new', '2026-08-02T00:00:00Z'),
			note('unrelated', HOUR_AGO)
		];
		expect(rank('qu', notes)).toEqual(['quick new', 'quick old', 'aquatic']);
	});

	it('breaks a tie by title', () => {
		const notes = [note('quiz', HOUR_AGO), note('Quarry', HOUR_AGO), note('quay', HOUR_AGO)];
		expect(rank('qu', notes)).toEqual(['Quarry', 'quay', 'quiz']);
	});

	it('never offers the note being written', () => {
		const notes = [note('quick', HOUR_AGO), note('quiet', HOUR_AGO)];
		expect(rank('qu', notes, 'quick')).toEqual(['quiet']);
	});

	it('puts the title typed whole above a recent longer one', () => {
		expect(rank('log', [note('Logbook', HOUR_AGO), note('Log', LAST_YEAR)])).toEqual([
			'Log',
			'Logbook'
		]);
	});

	it('keeps a scattered match, below every substring, even a recent one', () => {
		const notes = [note('Evergreen', HOUR_AGO), note('evening', LAST_YEAR)];
		expect(rank('ven', notes)).toEqual(['evening', 'Evergreen']);
		expect(rank('v', notes)).toHaveLength(2);
	});

	it('stops at the limit', () => {
		const notes = ['qa', 'qb', 'qc'].map((t) => note(t, HOUR_AGO));
		expect(rank('q', notes, '', 2)).toEqual(['qa', 'qb']);
	});
});

describe('offersNew', () => {
	const note = (title: string): Note => ({
		id: title,
		title,
		body: '',
		tags: [],
		created_at: '',
		updated_at: ''
	});
	const targets = linkTargets([note('Evergreen notes'), note('İstanbul')], '', 0);
	const offers = (query: string) => offersNew(query, rankTargets(query, targets));

	it('offers a title that folds to no listed one', () => {
		expect(offers('Ever')).toBe(true);
		expect(offers('Zqxv new')).toBe(true);
	});

	it('does not offer a title that folds to a listed one, or a blank one', () => {
		expect(offers('evergreen notes')).toBe(false);
		expect(offers('EVERGREEN NOTES')).toBe(false);
		expect(offers('İstanbul')).toBe(false);
		expect(offers('')).toBe(false);
		expect(offers('  ')).toBe(false);
	});
});
