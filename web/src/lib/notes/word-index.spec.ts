import { describe, expect, it, vi } from 'vitest';

import { rng } from '$lib/bench/corpus';
import {
	BUILD_TIMEOUT_MS,
	WordIndex,
	buildWordIndex,
	wordFinder,
	workerBuild,
	words,
	type Build,
	type Corpus,
	type Indexed
} from './word-index';
import { deferred, reference, refWords, tick } from './word-index-testing';

class TestCorpus implements Corpus {
	all: Indexed[] = [];
	#ids = new Map<string, Indexed>();
	constructor(all: Indexed[] = []) {
		this.set(all);
	}
	set(all: Indexed[]) {
		this.all = all;
		this.#ids = new Map(all.map((n) => [n.id, n]));
	}
	byId(id: string) {
		return this.#ids.get(id);
	}
}

let made = 0;
const stamp = (k: number) => `2026-01-01T00:00:${String(k).padStart(2, '0')}.000Z`;
function note(title: string, body = '', updated = made): Indexed {
	return {
		id: `n${String(made++).padStart(4, '0')}`,
		title,
		body,
		updated_at: stamp(updated % 60)
	};
}

async function indexed(notes: Indexed[]) {
	const corpus = new TestCorpus(notes);
	const idx = new WordIndex({ build: async (n) => buildWordIndex(n) });
	idx.replaced(corpus);
	await tick();
	expect(idx.ready).toBe(true);
	return {
		idx,
		corpus,
		ids: (q: string) => idx.search(q, corpus).map((n) => n.id)
	};
}

const VOCAB = [
	'garden',
	'Gardens',
	'gar',
	'den',
	'lantern',
	'lan',
	'Café',
	'cafés',
	'cafe',
	'evergreen',
	'한국어',
	'한국',
	'note',
	'x'
];
const SEPS = [' ', ' ', ' ', '-', ', ', '. ', '\n'];

describe('words', () => {
	it('agrees with a plain Unicode scan', () => {
		const rand = rng(7);
		const pool = [
			'Ab',
			'ç',
			'É',
			'1',
			' ',
			'-',
			'́',
			'가',
			'가',
			'',
			'—',
			'ß',
			'Σ',
			'.',
			'İ',
			'\u093E',
			'\u{1D49C}',
			'\u{1F600}',
			'\0',
			'が',
			'か\u3099',
			'क',
			'ि'
		];
		for (let i = 0; i < 2000; i++) {
			let s = '';
			for (let k = Math.floor(rand() * 10); k > 0; k--) s += pool[Math.floor(rand() * pool.length)];
			expect(words(s), JSON.stringify(s)).toEqual(refWords(s));
		}
	});

	it('removes diacritics and keeps Hangul syllables whole', () => {
		expect(words('Café, NAÏVE été 한국어')).toEqual(['cafe', 'naive', 'ete', '한국어']);
	});

	it('keeps marks outside Latin script', () => {
		expect(words('がき か\u3099き')).toEqual(['がき', 'がき']);
		expect(words('काम')).toEqual(['काम']);
	});
});

describe('wordFinder', () => {
	const RUN = /[0-9A-Za-z\u0080-￿]+/g;
	const WORD = /[\p{L}\p{N}\p{Co}][\p{L}\p{N}\p{Co}\p{M}]*/gu;
	const fold = (s: string) => s.toLowerCase().normalize('NFD');

	/** Folds whole prefixes, where the finder folds one code point at a time. */
	function place(s: string, wanted: string[]): number {
		for (const run of s.matchAll(RUN)) {
			for (const m of fold(run[0]).matchAll(WORD)) {
				if (!wanted.includes(refWords(m[0])[0]!)) continue;
				let k = 0;
				for (const ch of run[0]) {
					if (fold(run[0].slice(0, k + ch.length)).length > m.index) break;
					k += ch.length;
				}
				return run.index + k;
			}
		}
		return -1;
	}

	it('finds the place a plain scan finds', () => {
		const rand = rng(11);
		const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
		const pool = [
			...['cafe', 'Cafe', 'café', 'CAFÉ', 'café', 'cafés', 'garden', 'Gardens', 'gar'],
			...['i', 'İ', 'I', 'k', 'K', 's', 'ß', 'Σ', 'ς', 'σας', '12', 'x', 'don’t'],
			...['한국어', '한국', '한', '東京', 'が', 'が', '\u{1D49C}', '']
		];
		const seps = [' ', ' ', ' ', '\n', '-', '.', '_', '’', '“', '—', '…', ' ', '≠'];
		const joins = ['΅', '́', '\u{1F600}', '', ''];
		const other = ['cafes', 'ss', '"cafe garden"', 'zzz', 'don t', '12 x', 'が'];
		let found = 0;
		for (let i = 0; i < 6000; i++) {
			let s = '';
			for (let k = Math.floor(rand() * 10); k > 0; k--) {
				s += pick(pool) + pick(rand() < 0.8 ? seps : joins);
			}
			const q = rand() < 0.8 ? `${pick(pool)} ${pick(pool)}` : pick(other);
			const want = place(s, refWords(q));
			expect(wordFinder(q)(s), JSON.stringify([q, s])).toBe(want);
			if (want >= 0) found++;
		}
		expect(found).toBeGreaterThan(1500);
	});

	it('compares words as the index does', () => {
		expect(wordFinder('cafe')('Le Café du coin')).toBe(3);
		expect(wordFinder('CAFÉ')('a cafe')).toBe(2);
		expect(wordFinder('gar')('garden, then gar')).toBe(13);
		expect(wordFinder('t')('don’t')).toBe(4);
		expect(wordFinder('東京')('今日は、東京。')).toBe(4);
	});

	it('finds nothing for a query with no word', () => {
		expect(wordFinder('—')('a — b')).toBe(-1);
		expect(wordFinder('')('a')).toBe(-1);
	});

	it("doesn't keep a place from one text to the next", () => {
		const find = wordFinder('garden');
		expect(find('a garden')).toBe(2);
		expect(find('garden')).toBe(0);
		expect(find('no')).toBe(-1);
		expect(find('é garden')).toBe(2);
	});
});

describe('WordIndex against a plain scan', () => {
	const gen = (rand: () => number) => {
		const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
		const text = (min: number, max: number) => {
			let s = '';
			for (let k = min + Math.floor(rand() * (max - min + 1)); k > 0; k--) {
				s += pick(VOCAB) + (k > 1 ? pick(SEPS) : '');
			}
			return s;
		};
		const make = (): Indexed => note(text(1, 3), text(0, 10), Math.floor(rand() * 8));
		const query = () => {
			const parts: string[] = [];
			for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) {
				const w = pick(VOCAB);
				const r = rand();
				if (r < 0.25) parts.push(rand() < 0.5 ? w.toUpperCase() : w);
				else if (r < 0.4) parts.push(w.slice(0, 1 + Math.floor(rand() * w.length)));
				else if (r < 0.5) parts.push(w.slice(1, Math.max(2, w.length - 1)));
				else if (r < 0.65) parts.push(`"${w} ${pick(VOCAB)}"`);
				else if (r < 0.72) parts.push(`"${w.slice(1)}"`);
				else if (r < 0.82) parts.push(`${w}-${pick(VOCAB)}`);
				else if (r < 0.9) parts.push(pick(['.', '—', '!!', 'ा']));
				else if (r < 0.95) parts.push(`"${w}`);
				else parts.push(`${w},`);
			}
			return parts.join(' ');
		};
		return { pick, make, query };
	};

	for (const [seed, size] of [
		[1, 1000],
		[2, 3],
		[3, 1],
		[4, 0],
		[5, 6]
	] as const) {
		it(`matches the reference through random edits (seed ${seed}, rebuild size ${size})`, async () => {
			const rand = rng(seed);
			const { pick, make, query } = gen(rand);
			const { build, queue, drain } = deferred();
			const corpus = new TestCorpus(Array.from({ length: 12 }, make));
			const idx = new WordIndex({ build, rebuildSize: size });
			idx.replaced(corpus);
			await drain();
			let checked = 0;
			for (let step = 0; step < 150; step++) {
				const op = rand();
				const all = corpus.all;
				if (op < 0.2) {
					const n = make();
					corpus.set([n, ...all]);
					idx.owe(n.id);
				} else if (op < 0.5 && all.length > 0) {
					const at = Math.floor(rand() * all.length);
					const old = all[at]!;
					const n = { ...old, ...(rand() < 0.5 ? { title: make().title } : { body: make().body }) };
					corpus.set(all.map((x, i) => (i === at ? n : x)));
					idx.owe(n.id);
				} else if (op < 0.65 && all.length > 0) {
					const gone = pick(all);
					corpus.set(all.filter((x) => x !== gone));
					idx.replaced(corpus);
				} else if (op < 0.75) {
					corpus.set(all.map((x) => (rand() < 0.2 ? { ...x, body: make().body } : { ...x })));
					idx.replaced(corpus);
				} else if (op < 0.85) {
					await drain();
				}
				for (let k = 0; k < 3; k++) {
					const q = query();
					let got = idx.search(q, corpus);
					if (queue.length > 0) {
						for (const n of got) expect(corpus.byId(n.id), q).toBe(n);
						expect(new Set(got).size, q).toBe(got.length);
						if (rand() < 0.5) continue;
						for (let tries = 0; queue.length > 0 && tries < 5; tries++) {
							await drain();
							got = idx.search(q, corpus);
						}
						if (queue.length > 0) continue;
					}
					checked++;
					const want = reference(corpus.all, q);
					expect(new Set(got), q).toEqual(new Set(want));
					expect(got, q).toEqual(want);
					expect(idx.count(q, corpus), q).toBe(want.length);
				}
			}
			expect(checked).toBeGreaterThan(150);
		});
	}
});

describe('vectors from the server', () => {
	it('matches a title word', async () => {
		const n = note('Vim grammar for stacks');
		const { ids } = await indexed([n]);
		expect(ids('grammar')).toEqual([n.id]);
	});

	it('matches a title prefix, and a substring by the title rule', async () => {
		const shadow = note('Shadow of the wind');
		const shade = note('Shade tree mechanics');
		const { ids } = await indexed([shadow, shade, note('Unrelated', 'a shadowing concern')]);
		expect(new Set(ids('shad'))).toEqual(new Set([shadow.id, shade.id]));
		expect(ids('adow')).toEqual([shadow.id]);
	});

	it('puts a title prefix before a body word', async () => {
		const shadow = note('Shadow of the wind');
		const body = note('Unrelated', 'the word shad appears');
		const shade = note('Shade tree mechanics');
		const { ids } = await indexed([shadow, body, shade]);
		const got = ids('shad');
		expect(got).toHaveLength(3);
		expect(got[2]).toBe(body.id);
		expect(new Set(got.slice(0, 2))).toEqual(new Set([shadow.id, shade.id]));
	});

	it('ignores a NUL', async () => {
		const n = note('Notes', 'hello world');
		const { ids } = await indexed([n]);
		expect(ids('hello\0')).toEqual([n.id]);
		expect(ids('\0')).toEqual([]);
	});

	it('matches an earlier term inside a title, and the last word as a prefix', async () => {
		const n = note('Appendix', 'logbook entries');
		const { ids } = await indexed([n]);
		expect(ids('app logbook')).toEqual([n.id]);
		expect(ids('logbook app')).toEqual([n.id]);
	});

	it('only matches a quoted phrase in order', async () => {
		const n = note('Registers', 'the electric register');
		const { ids } = await indexed([n]);
		expect(ids('"electric register"')).toEqual([n.id]);
		expect(ids('"register electric"')).toEqual([]);
	});

	it('ranks a title hit above a newer body hit', async () => {
		const titled = note('Piranesi', 'a house of statues');
		const mentioned = note('Reading list', 'piranesi, then the rest');
		const { ids } = await indexed([mentioned, titled]);
		expect(ids('piranesi')).toEqual([titled.id, mentioned.id]);
	});

	it('treats FTS5 operators as ordinary words', async () => {
		const n = note('Cats and dogs', 'near the door');
		const { ids } = await indexed([n, note('Dogs', 'at the door')]);
		expect(ids('cats AND')).toEqual([n.id]);
		expect(ids('NEAR door')).toEqual([n.id]);
	});

	it('takes the last bare word as the prefix, after a phrase', async () => {
		const n = note('Piranesi', 'on the reading list');
		const { ids } = await indexed([n]);
		expect(ids('piran "reading list"')).toEqual([n.id]);
	});

	it('drops a term with no word in it', async () => {
		const n = note('Notes', 'hello world');
		const { ids } = await indexed([n]);
		for (const q of ['hello ा', 'hello .', 'hello َ', 'hello — —']) {
			expect(ids(q), q).toEqual([n.id]);
		}
	});

	it('narrows by a private-use character', async () => {
		const marked = note('Marked', 'hello ');
		const { ids } = await indexed([note('Notes', 'hello world'), marked]);
		expect(ids('hello ')).toEqual([marked.id]);
	});

	it('answers unparseable input with nothing', async () => {
		const { ids } = await indexed([note('Some note', 'some body')]);
		expect(ids('"unclosed')).toEqual([]);
		expect(ids('!!!')).toEqual([]);
		expect(ids('ा')).toEqual([]);
	});

	it('matches a body word', async () => {
		const body =
			'padding words before the match '.repeat(5) +
			' the failure mode of every notes app is the write-only append log ' +
			'and padding words after the match too'.repeat(5);
		const n = note('Evergreen notes', body);
		const { ids } = await indexed([n, note('Unrelated', 'nothing to see')]);
		expect(ids('append')).toEqual([n.id]);
	});
});

describe('the title rule', () => {
	it('matches a term inside a title word', async () => {
		const n = note('Garden');
		const { ids } = await indexed([n, note('Other', 'garden')]);
		expect(ids('ard')).toEqual([n.id]);
	});

	it('matches a phrase across two title words', async () => {
		const n = note('Garden of forking paths');
		const { ids } = await indexed([n, note('Other', 'garden of forking paths')]);
		expect(ids('"n of"')).toEqual([n.id]);
	});

	it('applies to an earlier term', async () => {
		const n = note('Garden', 'log');
		const { ids } = await indexed([n, note('Log', 'card')]);
		expect(ids('ard log')).toEqual([n.id]);
	});

	it('orders word starts, then other title hits, then the rest', async () => {
		const start = note('Lantern');
		const inside = note('Atlantic');
		const body = note('Other', 'lan lan lan');
		const { ids } = await indexed([body, inside, start]);
		expect(ids('lan')).toEqual([start.id, inside.id, body.id]);
		expect(new Set(ids('"lan"'))).toEqual(new Set([start.id, inside.id, body.id]));
	});

	it('ranks a title-only hit above an equal body-only hit', async () => {
		const titled = note('Garden', 'x');
		const bodied = note('Other', 'ard');
		const { ids } = await indexed([titled, bodied]);
		expect(ids('"ard"')).toEqual([titled.id, bodied.id]);
	});

	it('only folds Latin diacritics', async () => {
		const cafe = note('One', 'café');
		const kana = note('Two', 'がき');
		const hindi = note('Three', 'काम');
		const hangul = note('Four', '한국어');
		const { ids } = await indexed([cafe, kana, hindi, hangul]);
		expect(ids('"cafe"')).toEqual([cafe.id]);
		expect(ids('"かき"')).toEqual([]);
		expect(ids('"がき"')).toEqual([kana.id]);
		expect(ids('"कम"')).toEqual([]);
		expect(ids('"काम"')).toEqual([hindi.id]);
		expect(ids('"한국"')).toEqual([]);
		expect(ids('"한국어"')).toEqual([hangul.id]);
	});

	it('breaks ties by the stamp as a string, whatever its form', async () => {
		const whole = { ...note('One', 'tie'), updated_at: '2026-01-01T00:00:00Z' };
		const fraction = { ...note('Two', 'tie'), updated_at: '2026-01-01T00:00:00.500Z' };
		const { ids } = await indexed([fraction, whole]);
		expect('2026-01-01T00:00:00Z' > '2026-01-01T00:00:00.500Z').toBe(true);
		expect(ids('tie')).toEqual([whole.id, fraction.id]);
	});

	it('removes diacritics for words and keeps them for the title rule', async () => {
		const cafe = note('Café');
		const cafes = note('Cafés');
		const { ids } = await indexed([cafe, cafes, note('Other')]);
		expect(new Set(ids('cafe'))).toEqual(new Set([cafe.id, cafes.id]));
		expect(ids('"cafe"')).toEqual([cafe.id]);
		expect(ids('afe')).toEqual([]);
		expect(ids('"afé"').sort()).toEqual([cafe.id, cafes.id].sort());
	});
});

describe('owed notes and rebuilds', () => {
	it('shows an edit at the next search, and drops a removed note', async () => {
		const a = note('Alpha', 'one');
		const b = note('Beta', 'two');
		const { idx, corpus, ids } = await indexed([a, b]);
		const edited = { ...a, body: 'three' };
		corpus.set([edited, b]);
		idx.owe(a.id);
		expect(ids('three')).toEqual([a.id]);
		expect(idx.search('three', corpus)[0]).toBe(edited);
		expect(ids('one')).toEqual([]);
		corpus.set([edited]);
		idx.replaced(corpus);
		expect(ids('two')).toEqual([]);
		expect(idx.count('beta', corpus)).toBe(0);
	});

	it('re-indexes nothing when the corpus is replaced with the same content', async () => {
		const { build, drain } = deferred();
		const notes = [note('Alpha', 'one'), note('Beta', 'two')];
		const corpus = new TestCorpus(notes);
		// One owed note would start a build.
		const idx = new WordIndex({ build, rebuildSize: 0 });
		idx.replaced(corpus);
		await drain();
		expect(build).toHaveBeenCalledTimes(1);
		const copies = notes.map((n) => ({ ...n, updated_at: stamp(59) }));
		corpus.set(copies);
		idx.replaced(corpus);
		expect(idx.search('one', corpus)).toEqual([copies[0]]);
		expect(idx.search('one', corpus)[0]).toBe(copies[0]);
		expect(build).toHaveBeenCalledTimes(1);
		corpus.set([{ ...copies[0]!, body: 'uno' }, copies[1]!]);
		idx.replaced(corpus);
		idx.search('one', corpus);
		expect(build).toHaveBeenCalledTimes(2);
	});

	it('rebuilds past the rebuild size, and the swap applies edits made during the build', async () => {
		const { build, queue, drain } = deferred();
		const notes = Array.from({ length: 6 }, (_, i) => note(`Note ${i}`, 'old'));
		const corpus = new TestCorpus(notes);
		const onSwap = vi.fn();
		const idx = new WordIndex({ build, rebuildSize: 2, onSwap });
		idx.replaced(corpus);
		await drain();
		expect(onSwap).toHaveBeenCalledTimes(1);

		corpus.set(notes.map((n, i) => (i < 3 ? { ...n, body: 'new' } : n)));
		for (const n of notes.slice(0, 3)) idx.owe(n.id);
		expect(idx.search('new', corpus)).toEqual([]);
		expect(queue).toHaveLength(1);
		expect(idx.count('old', corpus)).toBe(6);

		corpus.set(corpus.all.map((n, i) => (i === 5 ? { ...n, body: 'later' } : n)));
		idx.owe(notes[5]!.id);
		await drain();
		expect(onSwap).toHaveBeenCalledTimes(2);
		expect(new Set(idx.search('new', corpus))).toEqual(new Set(corpus.all.slice(0, 3)));
		expect(idx.search('later', corpus)).toEqual([corpus.all[5]]);
		expect(idx.count('old', corpus)).toBe(2);
		expect(queue).toHaveLength(0);
	});

	it('is not ready before the first base', async () => {
		const { build, drain } = deferred();
		const corpus = new TestCorpus([note('Alpha')]);
		const onSwap = vi.fn();
		const idx = new WordIndex({ build, onSwap });
		expect(idx.ready).toBe(false);
		expect(idx.search('alpha', corpus)).toEqual([]);
		idx.replaced(corpus);
		idx.replaced(corpus);
		expect(build).toHaveBeenCalledTimes(1);
		expect(idx.ready).toBe(false);
		await drain();
		expect(idx.ready).toBe(true);
		expect(onSwap).toHaveBeenCalledTimes(1);
		expect(idx.count('alpha', corpus)).toBe(1);
	});

	it('builds nothing for an empty corpus, and builds once a note arrives', async () => {
		const { build, drain } = deferred();
		const corpus = new TestCorpus();
		const idx = new WordIndex({ build });
		idx.replaced(corpus);
		expect(build).not.toHaveBeenCalled();
		expect(idx.ready).toBe(false);
		expect(idx.search('alpha', corpus)).toEqual([]);
		const n = note('Alpha');
		corpus.set([n]);
		idx.owe(n.id);
		expect(idx.search('alpha', corpus)).toEqual([]);
		expect(build).toHaveBeenCalledTimes(1);
		await drain();
		expect(idx.search('alpha', corpus)).toEqual([n]);
	});

	it('waits for replaced after a build fails', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		let fail = true;
		const build = vi.fn<Build>(async (notes) => {
			if (fail) throw new Error('boom');
			return buildWordIndex(notes);
		});
		const corpus = new TestCorpus([note('Alpha')]);
		const idx = new WordIndex({ build });
		idx.replaced(corpus);
		await tick();
		expect(error).toHaveBeenCalledOnce();
		fail = false;
		expect(idx.search('alpha', corpus)).toEqual([]);
		expect(build).toHaveBeenCalledOnce();
		idx.replaced(corpus);
		await tick();
		expect(build).toHaveBeenCalledTimes(2);
		expect(idx.search('alpha', corpus)).toEqual(corpus.all);
		error.mockRestore();
	});

	it('reports each build that fails with no base, and no rebuild that fails', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		let fail = true;
		const build = vi.fn<Build>(async (notes) => {
			if (fail) throw new Error('boom');
			return buildWordIndex(notes);
		});
		const a = note('Alpha', 'one');
		const corpus = new TestCorpus([a]);
		const onFail = vi.fn();
		const idx = new WordIndex({ build, rebuildSize: 0, onFail });
		idx.replaced(corpus);
		await tick();
		expect(onFail).toHaveBeenCalledTimes(1);
		idx.replaced(corpus);
		await tick();
		expect(onFail).toHaveBeenCalledTimes(2);
		fail = false;
		idx.replaced(corpus);
		await tick();
		expect(idx.ready).toBe(true);
		fail = true;
		corpus.set([{ ...a, body: 'two' }]);
		idx.owe(a.id);
		idx.search('two', corpus);
		await tick();
		expect(build).toHaveBeenCalledTimes(4);
		expect(onFail).toHaveBeenCalledTimes(2);
		error.mockRestore();
	});

	it('applies owed notes in place once a rebuild fails', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		let fail = false;
		const build = vi.fn<Build>(async (notes) => {
			if (fail) throw new Error('boom');
			return buildWordIndex(notes);
		});
		const a = note('Alpha', 'one');
		const corpus = new TestCorpus([a]);
		const idx = new WordIndex({ build, rebuildSize: 0 });
		idx.replaced(corpus);
		await tick();
		fail = true;
		corpus.set([{ ...a, body: 'two' }]);
		idx.owe(a.id);
		expect(idx.search('two', corpus)).toEqual([]);
		await tick();
		expect(idx.search('two', corpus)).toEqual(corpus.all);
		expect(build).toHaveBeenCalledTimes(2);
		error.mockRestore();
	});

	it('survives a build function that throws at once', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const build = vi.fn<Build>(() => {
			throw new Error('sync');
		});
		const corpus = new TestCorpus([note('Alpha')]);
		const idx = new WordIndex({ build });
		expect(() => idx.replaced(corpus)).not.toThrow();
		expect(idx.search('alpha', corpus)).toEqual([]);
		await tick();
		expect(error).toHaveBeenCalledOnce();
		idx.replaced(corpus);
		expect(build).toHaveBeenCalledTimes(2);
		await tick();
		error.mockRestore();
	});

	it('indexes the later of two posted notes with one id', async () => {
		const a = note('Alpha', 'first');
		const b = { ...a, body: 'second' };
		const corpus = new TestCorpus([a, b]);
		const idx = new WordIndex({ build: async (n) => buildWordIndex(n) });
		idx.replaced(corpus);
		await tick();
		expect(idx.search('alpha', corpus)).toEqual([b]);
		expect(idx.search('first', corpus)).toEqual([]);
		corpus.set([b]);
		idx.replaced(corpus);
		expect(idx.search('alpha', corpus)).toEqual([b]);
		expect(idx.count('second', corpus)).toBe(1);
	});

	it('adds nothing for an owed note whose text is the same', async () => {
		const { build, drain } = deferred();
		const a = note('Alpha', 'one');
		const corpus = new TestCorpus([a, note('Beta', 'two')]);
		const idx = new WordIndex({ build, rebuildSize: 0 });
		idx.replaced(corpus);
		await drain();
		const retagged = { ...a, updated_at: stamp(59) };
		corpus.set([retagged, corpus.all[1]!]);
		idx.owe(a.id);
		expect(idx.search('one', corpus)[0]).toBe(retagged);
		expect(build).toHaveBeenCalledTimes(1);
	});

	it('takes back an id that was deleted and made again', async () => {
		const a = note('Alpha', 'one');
		const { idx, corpus, ids } = await indexed([a, note('Beta')]);
		corpus.set([corpus.all[1]!]);
		idx.replaced(corpus);
		expect(ids('alpha')).toEqual([]);
		const again = { ...a, title: 'Gamma', body: 'three' };
		corpus.set([again, ...corpus.all]);
		idx.owe(a.id);
		expect(idx.search('three', corpus)).toEqual([again]);
		expect(ids('alpha')).toEqual([]);
		expect(ids('one')).toEqual([]);
	});

	it('reuses its scratch space with no stale value between queries', async () => {
		const { ids } = await indexed([note('Garden', 'lantern'), note('Lantern', 'garden')]);
		const first = ids('garden');
		expect(ids('lantern garden')).toHaveLength(2);
		expect(ids('zzz')).toEqual([]);
		expect(ids('garden')).toEqual(first);
	});
});

describe('workerBuild', () => {
	it('falls back to this thread when the worker never answers', async () => {
		vi.useFakeTimers();
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const silent = { postMessage: vi.fn(), terminate: vi.fn() };
		const spawn = vi.fn(() => silent as unknown as Worker);
		const build = workerBuild(spawn);
		const notes = [note('Alpha', 'one')];
		const pending = build(notes);
		await vi.advanceTimersByTimeAsync(BUILD_TIMEOUT_MS);
		expect(await pending).toEqual(buildWordIndex(notes));
		expect(silent.terminate).toHaveBeenCalledOnce();
		expect(await build(notes)).toEqual(buildWordIndex(notes));
		expect(silent.postMessage).toHaveBeenCalledOnce();
		expect(spawn).toHaveBeenCalledOnce();
		expect(error).toHaveBeenCalledOnce();
		error.mockRestore();
		vi.useRealTimers();
	});
});
