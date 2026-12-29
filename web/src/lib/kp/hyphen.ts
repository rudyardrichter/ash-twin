// Liang's hyphenation algorithm, as TeX uses it.
//
// A hyphenator's fragments must join back into the token it was given.
// kp-layout's boxes have character offsets into the paragraph, so a lost or
// added character would shift every offset after it.

export interface Patterns {
	leftMin: number;
	rightMin: number;
	patterns: Record<number, string>;
}

export type Hyphenator = (word: string) => string[];

interface Node {
	kids: Map<number, Node>;
	/** Liang priorities, one per gap in the matched fragment. */
	points: Uint8Array | null;
}

const node = (): Node => ({ kids: new Map(), points: null });

function buildTrie(patterns: Record<number, string>): Node {
	const root = node();
	for (const [key, group] of Object.entries(patterns)) {
		const len = Number(key);
		for (let at = 0; at + len <= group.length; at += len) {
			const chunk = group.slice(at, at + len);
			// A digit is the priority of the gap before the next letter, so points
			// has one more entry than the chunk has letters.
			const points = new Uint8Array(chunk.length + 1);
			let t = root;
			let letters = 0;
			for (let i = 0; i < chunk.length; i++) {
				const c = chunk.charCodeAt(i);
				if (c >= 48 && c <= 57) {
					points[letters] = c - 48;
					continue;
				}
				let kid = t.kids.get(c);
				if (!kid) {
					kid = node();
					t.kids.set(c, kid);
				}
				t = kid;
				letters++;
			}
			t.points = points.subarray(0, letters + 1);
		}
	}
	return root;
}

function enforceMins(frags: string[], leftMin: number, rightMin: number): string[] {
	const out = frags.slice();
	while (out.length > 1 && out[0]!.length < leftMin) out.splice(0, 2, out[0]! + out[1]!);
	while (out.length > 1 && out[out.length - 1]!.length < rightMin) {
		out.splice(-2, 2, out[out.length - 2]! + out[out.length - 1]!);
	}
	return out;
}

const LEADING = /^[^\p{L}\p{N}]+/u;
const TRAILING = /[^\p{L}\p{N}]+$/u;

/**
 * Across a digit or a non-breaking space the patterns would score each run of
 * letters as its own word, and could break right after the non-breaking space.
 */
const ONE_WORD = /^\p{L}+$/u;

/** Memoized by token; the caller must not change a returned array. */
export function makeHyphenator(data: Patterns, cache = new Map<string, string[]>()): Hyphenator {
	const trie = buildTrie(data.patterns);
	const { leftMin, rightMin } = data;

	const split = (word: string): string[] => {
		// The patterns are lowercase and anchor on `_` at each end.
		const padded = `_${word.toLowerCase()}_`;
		const n = padded.length;
		const points = new Uint8Array(n + 1);
		for (let i = 0; i < n; i++) {
			let t: Node | undefined = trie;
			for (let j = i; j < n && t; j++) {
				t = t.kids.get(padded.charCodeAt(j));
				if (!t?.points) continue;
				const p = t.points;
				for (let k = 0; k < p.length; k++) {
					const v = p[k]!;
					if (v > points[i + k]!) points[i + k] = v;
				}
			}
		}

		// points[i] is the priority of the gap before padded[i], and the leading
		// `_` offsets padded by one character from `word`.
		const frags: string[] = [];
		let last = 0;
		for (let i = 1; i < word.length; i++) {
			if (points[i + 1]! % 2 === 1) {
				frags.push(word.slice(last, i));
				last = i;
			}
		}
		frags.push(word.slice(last));
		return frags;
	};

	return (token: string): string[] => {
		const hit = cache.get(token);
		if (hit) return hit;
		if (cache.size >= 20_000) cache.clear();

		const lead = (LEADING.exec(token) ?? [''])[0];
		const trail = lead.length === token.length ? '' : (TRAILING.exec(token) ?? [''])[0];
		const core = token.slice(lead.length, token.length - trail.length);

		let out: string[];
		if (core.length < leftMin + rightMin || !ONE_WORD.test(core)) {
			out = [token];
		} else {
			const frags = enforceMins(split(core), leftMin, rightMin);
			if (frags.length < 2) {
				out = [token];
			} else {
				out = frags.slice();
				out[0] = lead + out[0];
				out[out.length - 1] += trail;
			}
		}
		cache.set(token, out);
		return out;
	};
}
