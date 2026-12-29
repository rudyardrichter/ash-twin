import { describe, expect, it } from 'vitest';
import vectors from '../../../../docs/query-language.vectors.json';
import { classify } from './query';
import { isTagName, normalizeTag, tagSuggestions, typedTag } from './tags';

const counts = [
	{ tag: 'botany', n: 4 },
	{ tag: 'robot', n: 3 },
	{ tag: 'Cabot', n: 2 },
	{ tag: 'inbox', n: 1 }
];
const tags = (text: string, have: string[] = []) =>
	tagSuggestions(counts, have, text).map((c) => c.tag);

describe('tagSuggestions', () => {
	it('offers every tag the note lacks when nothing is typed', () => {
		expect(tags('')).toEqual(['botany', 'robot', 'Cabot', 'inbox']);
		expect(tags('', ['robot'])).toEqual(['botany', 'Cabot', 'inbox']);
	});

	it('matches the typed text anywhere in the tag, not only at its head', () => {
		expect(tags('bot')).toEqual(['botany', 'robot', 'Cabot']);
		expect(tags('ox')).toEqual(['inbox']);
	});

	it('folds case both ways and ignores surrounding whitespace', () => {
		expect(tags('BOT')).toEqual(['botany', 'robot', 'Cabot']);
		expect(tags('  cab ')).toEqual(['Cabot']);
		expect(tags('   ')).toEqual(['botany', 'robot', 'Cabot', 'inbox']);
	});

	it('normalizes the query the way a committed tag is', () => {
		const multi = [{ tag: 'side-project', n: 1 }];
		expect(tagSuggestions(multi, [], 'side project')).toEqual(multi);
		expect(tagSuggestions(multi, [], 'de pro')).toEqual(multi);
	});

	it('excludes by exact tag, since Cabot and cabot are distinct tags', () => {
		expect(tags('', ['cabot'])).toContain('Cabot');
		expect(tags('', ['Cabot'])).not.toContain('Cabot');
	});

	it('returns the entries whole', () => {
		expect(tagSuggestions(counts, [], 'ox')).toEqual([{ tag: 'inbox', n: 1 }]);
	});

	it('keeps the order it was given', () => {
		expect(tags('o')).toEqual(['botany', 'robot', 'Cabot', 'inbox']);
	});

	it('returns nothing for text no tag contains', () => {
		expect(tags('zzz')).toEqual([]);
	});

	it('never offers a tag no query can name, since picking it would write one', () => {
		const stored = [
			{ tag: 'reading log', n: 2 },
			{ tag: 'reading-log', n: 1 },
			{ tag: '-reading', n: 1 }
		];
		expect(tagSuggestions(stored, [], 'read').map((c) => c.tag)).toEqual(['reading-log']);
	});
});

// core's tests check tags::normalize against these same vectors.
describe('normalizeTag: the tagWrites vectors', () => {
	for (const v of vectors.tagWrites) {
		it(`${JSON.stringify(v.raw)} writes ${JSON.stringify(v.tag)}`, () => {
			expect(normalizeTag(v.raw)).toBe(v.tag);
		});
	}

	it('only writes tags a query can name, and the query names that tag', () => {
		for (const { tag } of vectors.tagWrites) {
			if (tag === '') continue;
			expect(isTagName(tag)).toBe(true);
			expect(normalizeTag(tag)).toBe(tag);
			expect(classify(`tag:${tag}`)).toEqual({ kind: 'tag', name: tag });
		}
	});
});

describe('typedTag', () => {
	it('only drops characters no tag can carry, so an edit never eats a dash', () => {
		expect(typedTag('café')).toBe('caf');
		expect(typedTag('proj:alpha')).toBe('proj:alpha');
		expect(typedTag('reading log ')).toBe('reading log ');
		expect(typedTag('-do')).toBe('-do');
		expect(typedTag(' x')).toBe(' x');
	});
});

describe('isTagName', () => {
	it('is the charset, with no leading dash', () => {
		expect(['a', 'A9', 'reading-log', '_x', 'x_', 'x-', 'a--b', 'a:b', ':'].every(isTagName)).toBe(
			true
		);
		expect(['', '-', '-x', '-:', 'a b', 'a/b', 'café'].some(isTagName)).toBe(false);
	});
});
