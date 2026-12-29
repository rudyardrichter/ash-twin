// Fixed seed and no Date.now(), so every run gets the same input.
// The shape matches the corpus of core/benches/engine.rs.

import type { Note } from '$lib/notes/types';

/** splitmix32, the same sequence for a seed on every platform. */
export function rng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x9e3779b9) >>> 0;
		let z = s;
		z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
		z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
		z = (z ^ (z >>> 15)) >>> 0;
		return z / 0x100000000;
	};
}

const WORDS = [
	'garden',
	'ledger',
	'harbor',
	'sketch',
	'lantern',
	'timber',
	'meadow',
	'cipher',
	'anchor',
	'violet',
	'summit',
	'hollow',
	'ribbon',
	'quarry',
	'drift',
	'ember',
	'canvas',
	'orchard',
	'signal',
	'marble',
	'thicket',
	'vessel',
	'parlor',
	'cobble',
	'juniper',
	'saddle',
	'wander',
	'gravel',
	'plume',
	'tundra',
	'basalt',
	'clover'
];

/** In every body. */
export const COMMON_WORD = 'evergreen';
/** In 1% of bodies. */
export const RARE_WORD = 'xanthic';

export const title = (i: number) => `Bench Note ${String(i).padStart(5, '0')}`;

const LINKS_PER_NOTE = 3;
const WORDS_PER_NOTE = 120;

export function makeBody(rand: () => number, i: number, corpus: number): string {
	const parts = [`# ${title(i)}\n\n`];
	for (let w = 0; w < WORDS_PER_NOTE; w++) {
		if (w > 0) parts.push(w % 14 === 0 ? '\n' : ' ');
		parts.push(WORDS[Math.floor(rand() * WORDS.length)]!);
	}
	for (let l = 0; l < LINKS_PER_NOTE; l++) {
		parts.push(`\nsee [[${title(Math.floor(rand() * corpus))}]]`);
	}
	parts.push(' ', COMMON_WORD);
	if (i % 100 === 0) parts.push(' ', RARE_WORD);
	return parts.join('');
}

/** Timestamps are in pseudo-random order. Monotone stamps would give
`match()`'s sort one presorted run, its O(n) best case, and
understate the per-keystroke cost about tenfold at 10k notes. */
export function makeCorpus(n: number): Note[] {
	const rand = rng(0x5eedab1e);
	const notes: Note[] = [];
	for (let i = 0; i < n; i++) {
		const stamp = new Date(Date.UTC(2026, 0, 1) + Math.floor(rand() * n) * 61_000).toISOString();
		notes.push({
			id: `bench${String(i).padStart(8, '0')}`,
			title: title(i),
			body: makeBody(rand, i, n),
			tags: i % 3 === 0 ? [] : i % 3 === 1 ? ['inbox'] : ['botc', 'ref'],
			created_at: stamp,
			updated_at: stamp
		});
	}
	return notes;
}

export function makeMarkdown(bytes: number): string {
	const rand = rng(0xd0c);
	const word = () => WORDS[Math.floor(rand() * WORDS.length)];
	const parts: string[] = [];
	let len = 0;
	let section = 0;
	while (len < bytes) {
		const chunk = [
			`## Section ${section++}\n\n`,
			`${word()} **${word()} ${word()}** ${word()} *${word()}* ${word()} ` +
				`[[${title(section)}]] ${word()} \`${word()}()\` ${word()} ` +
				`[${word()}](https://example.com/${word()}) ${word()} ~~${word()}~~.\n\n`,
			`- ${word()} ${word()}\n- ${word()} [[${title(section)}]]\n  - ${word()} nested\n\n`,
			`- [ ] ${word()} ${word()}\n- [x] ${word()}\n\n`
		].join('');
		parts.push(chunk);
		len += chunk.length;
	}
	return parts.join('');
}
