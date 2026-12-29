import { describe, expect, it } from 'vitest';

import { makeHyphenator } from './hyphen';
import { EN_US } from './patterns-en';

const KNOWN: [word: string, frags: string[]][] = [
	['hyphenation', ['hy', 'phen', 'ation']],
	['beautiful', ['beau', 'ti', 'ful']],
	['algorithm', ['al', 'go', 'rithm']],
	['paragraph', ['para', 'graph']],
	['typography', ['ty', 'pog', 'ra', 'phy']],
	['difficult', ['dif', 'fi', 'cult']],
	['understand', ['un', 'der', 'stand']],
	['representative', ['rep', 're', 'sen', 'ta', 'tive']],
	['elephant', ['ele', 'phant']]
];

describe('makeHyphenator', () => {
	const h = makeHyphenator(EN_US);

	it('splits words where TeX splits them', () => {
		for (const [word, frags] of KNOWN) expect(h(word)).toEqual(frags);
	});

	it('keeps case: the patterns match lowercased, the fragments do not', () => {
		expect(h('Typography')).toEqual(['Ty', 'pog', 'ra', 'phy']);
	});

	it('leaves a word with no break point whole', () => {
		expect(h('Knuth')).toEqual(['Knuth']);
		expect(h('world')).toEqual(['world']);
	});

	it('honors the min affixes: nothing shorter than 2 left or 3 right', () => {
		// "idea" and "away" both have interior break points the mins suppress
		expect(h('idea')).toEqual(['idea']);
		expect(h('away')).toEqual(['away']);
		for (const [word] of KNOWN) {
			const frags = h(word);
			expect(frags[0]?.length).toBeGreaterThanOrEqual(EN_US.leftMin);
			expect(frags[frags.length - 1]?.length).toBeGreaterThanOrEqual(EN_US.rightMin);
		}
	});

	it('is too short to break', () => {
		for (const w of ['a', 'ox', 'the', 'four']) expect(h(w)).toEqual([w]);
	});

	it('hyphenates through surrounding punctuation, keeping it attached', () => {
		expect(h('beautiful,')).toEqual(['beau', 'ti', 'ful,']);
		expect(h('(beautiful)')).toEqual(['(beau', 'ti', 'ful)']);
		expect(h('"beautiful."')).toEqual(['"beau', 'ti', 'ful."']);
	});

	it('leaves punctuation-only and empty tokens alone', () => {
		for (const t of ['', '...', '---', '?!']) expect(h(t)).toEqual([t]);
	});

	it('refuses a token joined by a non-breaking space', () => {
		for (const t of ['between\u00a0pages', '10\u00a0kilograms', 'January\u00a01st']) {
			expect(h(t)).toEqual([t]);
		}
	});

	it('refuses a token that is not one run of letters', () => {
		for (const t of ['10kilograms', 'x2beautiful', 'e.g.something', 'a/beautiful']) {
			expect(h(t)).toEqual([t]);
		}
	});

	it('always reassembles into exactly the token it was given', () => {
		const words = `Knuth and Plass published "Breaking Paragraphs into Lines" in 1981; the
			algorithm treats hyphenation points, inter-word spaces (glue), and penalties
			uniformly, which is why TeX's paragraphs still look better than a browser's.`
			.split(/\s+/)
			.filter(Boolean);
		for (const w of words) expect(h(w).join('')).toBe(w);
	});

	it('memoises: the same token comes back as the same array', () => {
		const first = h('hyphenation');
		expect(h('hyphenation')).toBe(first);
	});
});
