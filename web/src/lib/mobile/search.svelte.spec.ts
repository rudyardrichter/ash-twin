import { beforeEach, describe, expect, it } from 'vitest';

import { search } from '$lib/mobile/search.svelte';

function typing(q: string, caret = q.length) {
	search.q = q;
	search.caret = caret;
}

beforeEach(() => {
	search.hide();
});

describe('the term at the caret', () => {
	it('is the partial being typed, empty under a bare tag:', () => {
		typing('tag:bo');
		expect(search.partial).toBe('bo');
		typing('tag:');
		expect(search.partial).toBe('');
		typing('tag:kebab-');
		expect(search.partial).toBe('kebab-');
	});

	it('is null after a term is closed, and under free text', () => {
		// with the caret at its end, a whole term counts as being typed
		typing('tag:botc');
		expect(search.partial).toBe('botc');
		typing('tag:botc ');
		expect(search.partial).toBeNull();
		// `tag:-` is the untagged term, which is complete
		typing('tag:-');
		expect(search.partial).toBeNull();
		typing('piranesi tag:bo');
		expect(search.partial).toBeNull();
		typing('tag:a piranesi tag:bo');
		expect(search.partial).toBeNull();
	});

	it('is the token the caret is in, not the one the string ends with', () => {
		typing('tag:bo tag:x', 6);
		expect(search.partial).toBe('bo');
		typing('tag:a tag:bo piranesi', 12);
		expect(search.partial).toBe('bo');
	});

	it('names the whole token, so a tag run into free text matches nothing', () => {
		typing('tag:bopiranesi', 6);
		expect(search.partial).toBe('bopiranesi');
		expect(search.searchChips(['botc', 'books'])).toEqual([]);
	});
});

describe('completing a term', () => {
	it('replaces the partial and lands the caret after its space', () => {
		typing('tag:bo');
		search.completeTag('botc');
		expect(search.q).toBe('tag:botc ');
		expect(search.caret).toBe(9);
	});

	it('keeps a tail, single-spaced, with the caret before it', () => {
		typing('tag:bo piranesi', 6);
		search.completeTag('botc');
		expect(search.q).toBe('tag:botc piranesi');
		expect(search.caret).toBe(9);
	});

	it('rebuilds the run rather than leaving the splice a double space', () => {
		typing('tag:bo tag:x', 6);
		search.completeTag('botc');
		expect(search.q).toBe('tag:botc tag:x');
		expect(search.caret).toBe(9);
	});

	it('replaces the whole token when the caret sits inside a name', () => {
		typing('tag:books', 6);
		search.completeTag('books');
		expect(search.q).toBe('tag:books ');
		expect(search.caret).toBe(10);
	});

	it('writes one term, never two, when the run already carries it', () => {
		typing('tag:abc tag:b');
		search.completeTag('abc');
		expect(search.q).toBe('tag:abc ');
		expect(search.caret).toBe(8);
		typing('tag:bo tag:botc', 6);
		search.completeTag('botc');
		expect(search.q).toBe('tag:botc ');
	});

	it('does nothing without a partial', () => {
		typing('tag:botc ');
		search.completeTag('books');
		expect(search.q).toBe('tag:botc ');
	});
});

describe('toggling a term', () => {
	it('inserts at the end of the run, in front of the tail', () => {
		typing('piranesi');
		search.toggleTag('books');
		expect(search.q).toBe('tag:books piranesi');
		expect(search.caret).toBe(10);
		typing('tag:a x');
		search.toggleTag('b');
		expect(search.q).toBe('tag:a tag:b x');
		expect(search.caret).toBe(12);
	});

	it('removes the term and one separating space', () => {
		typing('tag:a tag:b x');
		search.toggleTag('a');
		expect(search.q).toBe('tag:b x');
		expect(search.caret).toBe(6);
		typing('tag:b tag:a x');
		search.toggleTag('a');
		expect(search.q).toBe('tag:b x');
		expect(search.caret).toBe(6);
		typing('tag:a ');
		search.toggleTag('a');
		expect(search.q).toBe('');
		expect(search.caret).toBe(0);
	});

	it('leaves the caret clear of the term it wrote, so the next tap toggles', () => {
		typing('');
		search.toggleTag('a');
		expect(search.q).toBe('tag:a ');
		expect(search.partial).toBeNull();
		search.toggleTag('b');
		expect(search.partial).toBeNull();
		search.toggleTag('b');
		expect(search.q).toBe('tag:a ');
	});

	it('never leaves the caret against a term, so the rail stays whole', () => {
		typing('tag:botc tag:prep ');
		search.toggleTag('botc');
		expect(search.q).toBe('tag:prep ');
		expect(search.partial).toBeNull();
	});

	it('single-spaces a run it did not write', () => {
		typing('tag:a  tag:b   piranesi');
		search.toggleTag('c');
		expect(search.q).toBe('tag:a tag:b tag:c piranesi');
	});

	it('lights exactly the terms of the leading run', () => {
		typing('tag:a piranesi tag:b');
		expect(search.runTags).toEqual(['a']);
	});
});

describe('a tap', () => {
	it('completes the partial, and toggles when there is none', () => {
		typing('tag:bo');
		search.tapTag('botc');
		expect(search.q).toBe('tag:botc ');
		search.tapTag('books');
		expect(search.q).toBe('tag:botc tag:books ');
		search.tapTag('botc');
		expect(search.q).toBe('tag:books ');
	});
});

describe('the rail', () => {
	const TAGS = ['Books', 'botc', 'coffee', 'kebab-case', 'to_do', 'café', '-x'];

	it('folds case to match, and shows every addressable tag under a bare tag:', () => {
		typing('tag:bo');
		expect(search.searchChips(TAGS)).toEqual(['Books', 'botc']);
		typing('tag:');
		expect(search.searchChips(TAGS)).toEqual(['Books', 'botc', 'coffee', 'kebab-case', 'to_do']);
		typing('tag:kebab-');
		expect(search.searchChips(TAGS)).toEqual(['kebab-case']);
	});

	it('collapses to nothing when no tag matches', () => {
		typing('tag:zz');
		expect(search.searchChips(TAGS)).toEqual([]);
	});

	it('omits tags the query language cannot name', () => {
		expect(search.searchChips(TAGS)).not.toContain('café');
		expect(search.searchChips(TAGS)).not.toContain('-x');
	});
});

describe('opening the bar', () => {
	it('seeds the list filter as a term, caret past its space', () => {
		search.show('botc');
		expect(search.q).toBe('tag:botc ');
		expect(search.caret).toBe(9);
		search.hide();
		search.show('kebab-case');
		expect(search.q).toBe('tag:kebab-case ');
	});

	it('seeds nothing from a filter no term can name', () => {
		search.show('café');
		expect(search.q).toBe('');
		search.show('-x');
		expect(search.q).toBe('');
		search.hide();
		search.show(null);
		expect(search.q).toBe('');
	});
});

describe('a pinned query', () => {
	it('opens the bar on the whole query, caret at its end', () => {
		search.query('tag:moss lichen');
		expect(search.open).toBe(true);
		expect(search.q).toBe('tag:moss lichen');
		expect(search.caret).toBe(15);
		expect(search.pending).toBe(15);
	});
});
