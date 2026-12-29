import { describe, expect, it } from 'vitest';

import type { Splice } from '$lib/notes/diff';

import { moveLine, remapFoldLines, spliceMoves } from './folds';
import { diffBodies, type UndoEntry } from './undo';

function entryFor(oldBody: string, newBody: string): UndoEntry {
	const e = diffBodies(oldBody, newBody);
	if (!e) throw new Error('bodies are identical');
	return e;
}

const BODY = '- a\n  - a1\n- b\n  - b1';

describe('remapFoldLines', () => {
	it('leaves a fold above the change alone', () => {
		const e = entryFor(BODY, '- a\n  - a1\n- b\n  - B1\n  - b2');
		expect(remapFoldLines([0], e)).toEqual([0]);
	});

	it('dd of a closed fold above another moves the lower one with its item', () => {
		const e = entryFor(BODY, '- b\n  - b1');
		expect(remapFoldLines([2], e)).toEqual([0]);
	});

	it('keeps a fold whose own line was rewritten in place (same-length replacement)', () => {
		const e = entryFor(BODY, '- a EDITED\n  - a1\n- b\n  - b1');
		expect(remapFoldLines([0, 2], e)).toEqual([0, 2]);
	});

	it('cc on an OPEN parent (1 line → 1 line) keeps its fold', () => {
		const e = entryFor(BODY, '- \n  - a1\n- b\n  - b1');
		expect(remapFoldLines([0, 2], e)).toEqual([0, 2]);
	});

	it('cc on a CLOSED fold (subtree → 1 line) drops that fold and shifts the next', () => {
		const e = entryFor(BODY, '- \n- b\n  - b1');
		expect(remapFoldLines([0, 2], e)).toEqual([1]);
	});

	it('o (which inserts a blank line) shifts folds below it by +1', () => {
		const e = entryFor(BODY, '- a\n  - a1\n\n- b\n  - b1');
		expect(remapFoldLines([0, 2], e)).toEqual([0, 3]);
	});

	it('a resize keeps a fold whose line survives inside the replaced region', () => {
		const e = entryFor(BODY, '- a\n  - a1 edited\n  - more\n- b\n  - b1 edited');
		expect(remapFoldLines([0, 2], e)).toEqual([0, 3]);
	});

	it('a split below a subtree keeps the parent and the fold nested under it', () => {
		const e = entryFor('- ab\n  - a1\n    - a1x\n- c', '- a\n  - a1\n    - a1x\n- b\n- c');
		expect(remapFoldLines([0, 1], e)).toEqual([0, 1]);
	});

	it('a split at an item start leaves the fold on the parent, not on the moved text', () => {
		const e = entryFor(BODY, '- \n  - a1\n- a\n- b\n  - b1');
		expect(remapFoldLines([0, 2], e)).toEqual([0, 3]);
	});
});

// The remap doesn't check that a line is still a fold; #writeBody in
// state.svelte.ts prunes those.
describe('remapFoldLines invariants, over random edits', () => {
	// Check with plain code and `expect` once; an `expect` per case times this
	// test out under a full parallel run.
	it('keeps folds in range, distinct, and in order', () => {
		const SEED = 7;
		let s = SEED;
		const rnd = (n: number) => (s = (s * 1103515245 + 12345) & 0x7fffffff) % n;
		let checked = 0;
		let failure: object | null = null;
		for (let iter = 0; iter < 20000 && !failure; iter++) {
			const old = Array.from({ length: 1 + rnd(8) }, () => `L${rnd(3)}`);
			const at = rnd(old.length);
			const del = rnd(old.length - at + 1);
			const ins = del === 0 ? 1 + rnd(3) : rnd(4);
			const neu = [...old];
			neu.splice(at, del, ...Array.from({ length: ins }, () => `L${rnd(3)}`));
			const oldBody = old.join('\n');
			const newBody = neu.join('\n');
			const e = diffBodies(oldBody, newBody);
			if (!e) continue;
			// a real `pane.closed` isn't sorted; toggleFold and toggleTreeAtCursor append
			const closed = old.map((_, i) => i).filter(() => rnd(2) === 0);
			const shuffled = [...closed];
			for (let i = shuffled.length - 1; i > 0; i--) {
				const j = rnd(i + 1);
				[shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
			}
			const out = remapFoldLines(closed, e);
			// `''.split('\n')` is one line, so count the body's lines, not `neu`
			const newLineCount = newBody.split('\n').length;
			const ordered = out.every(
				(l, k) => l >= 0 && l < newLineCount && (k === 0 || out[k - 1]! < l)
			);
			const shuffledOut = remapFoldLines(shuffled, e);
			const sortedShuffled = [...shuffledOut].sort((a, b) => a - b);
			if (!ordered || sortedShuffled.join() !== out.join())
				failure = { seed: SEED, iter, oldBody, newBody, closed, out, shuffled, shuffledOut };
			checked++;
		}
		expect(failure).toBeNull();
		expect(checked).toBeGreaterThan(15000);
	});
});

describe('spliceMoves', () => {
	const map = (body: string, splices: Splice[]) => {
		const moves = spliceMoves(body, splices);
		return (l: number) => moveLine(moves, l);
	};

	it('keeps a fold on a line a step both re-texted and moved', () => {
		const at = map('- alpha!\n- x\n- beta?\n  - kid', [
			{ at: 7, del: 5, insert: '' },
			{ at: 19, del: 1, insert: '' }
		]);
		expect(at(2)).toBe(1);
	});

	it('puts back a cut that ran into its renumbered twin’s marker', () => {
		// the cut and the renumber touch, so an undo puts them back as one splice
		const at = map('1. z\n2. a\n   - y', [{ at: 5, del: 1, insert: '2. a\n   - x\n3' }]);
		expect([0, 1, 2].map(at)).toEqual([0, 3, 4]);
	});

	it('takes a cut from the line its splice starts after', () => {
		const at = map('1. z\n2. a\n   - x\n3. a\n   - y', [
			{ at: 4, del: 12, insert: '' },
			{ at: 17, del: 1, insert: '2' }
		]);
		expect([0, 1, 2, 3].map(at)).toEqual([0, null, null, 1]);
	});

	it('takes the lines after a newline a cut at the note’s end starts with', () => {
		const at = map('- p\n  - c\n- q', [{ at: 9, del: 4, insert: '' }]);
		expect([0, 1, 2].map(at)).toEqual([0, 1, null]);
	});

	it('keeps every fold through a renumber too long to align', () => {
		const items = Array.from({ length: 300 }, (_, i) => `${i + 1}. item ${i}\n   - kid`);
		const body = Array.from({ length: 299 }, (_, i) => `${i + 1}. item ${i + 1}\n   - kid`).join(
			'\n'
		);
		const splices: Splice[] = [];
		for (let i = 1, at = 0; i < 300; i++) {
			splices.push({ at, del: String(i).length, insert: String(i + 1) });
			at = body.indexOf(`\n${i + 1}. item`, at) + 1;
		}
		splices[0]!.insert = items[0] + '\n2';
		let text = body;
		for (const s of [...splices].reverse())
			text = text.slice(0, s.at) + s.insert + text.slice(s.at + s.del);
		expect(text).toBe(items.join('\n'));
		expect([0, 200, 596].map(map(body, splices))).toEqual([2, 202, 598]);
	});
});
