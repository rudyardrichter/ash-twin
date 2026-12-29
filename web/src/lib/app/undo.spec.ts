import { describe, expect, it } from 'vitest';

import { applyBack, applyForward, changeEnd, diffBodies, UndoTree, type UndoEntry } from './undo';

describe('diffBodies', () => {
	it('returns null for identical bodies', () => {
		expect(diffBodies('a\nb', 'a\nb')).toBeNull();
	});

	it('captures a pure insertion as an empty oldLines', () => {
		expect(diffBodies('a\nc', 'a\nb\nc')).toEqual({ top: 1, oldLines: [], newLines: ['b'] });
	});

	it('captures a pure deletion as an empty newLines', () => {
		expect(diffBodies('a\nb\nc', 'a\nc')).toEqual({ top: 1, oldLines: ['b'], newLines: [] });
	});

	it('captures a replacement', () => {
		expect(diffBodies('a\nb\nc', 'a\nX\nY\nc')).toEqual({
			top: 1,
			oldLines: ['b'],
			newLines: ['X', 'Y']
		});
	});

	it('does not let prefix and suffix overlap on repeated lines', () => {
		const e = diffBodies('a\na', 'a')!;
		expect(applyForward('a\na', e)).toBe('a');
		expect(applyBack('a', e)).toBe('a\na');
	});

	it('handles whole-body replacement', () => {
		expect(diffBodies('a\nb', 'x')).toEqual({ top: 0, oldLines: ['a', 'b'], newLines: ['x'] });
	});
});

describe('applyForward / applyBack', () => {
	const cases: [string, string][] = [
		['a\nb\nc', 'a\nX\nc'],
		['a\nb\nc', 'a\nc'],
		['a\nc', 'a\nb1\nb2\nc'],
		['', 'x\ny'],
		['x\ny', ''],
		['same\nfirst\nlast', 'same\nother\nlast']
	];

	it('are exact inverses over diffBodies deltas', () => {
		for (const [before, after] of cases) {
			const e = diffBodies(before, after)!;
			expect(applyForward(before, e)).toBe(after);
			expect(applyBack(after, e)).toBe(before);
		}
	});
});

describe('changeEnd', () => {
	const end = (before: string, after: string, dir: 'undo' | 'redo') =>
		changeEnd(diffBodies(before, after)!, dir);

	it('lands after the text an undo put back, or before what it took away', () => {
		expect(end('x\nabc', 'x\nabcdef', 'undo')).toEqual([1, 3]);
		expect(end('x\nabc', 'x\nac', 'undo')).toEqual([1, 2]);
	});

	it('lands on a restored block, not the blank line under it', () => {
		expect(end('a\n\nb\n\nc', 'a\n\nc', 'undo')).toEqual([2, 1]);
	});

	it('lands after the text a redo wrote', () => {
		expect(end('x\nabc', 'x\nabcdef', 'redo')).toEqual([1, 6]);
		expect(end('- ab', '- a\n- b', 'redo')).toEqual([1, 2]);
		expect(end('- ab', '- a\n- b', 'undo')).toEqual([0, 3]);
	});
});

/** Drive a body through the tree the way state.svelte.ts does. */
function harness(body: string) {
	const tree = new UndoTree();
	return {
		tree,
		body,
		edit(newBody: string, curBefore = 0, curAfter = 0) {
			const e = diffBodies(this.body, newBody);
			if (e) tree.commit([e], curBefore, curAfter);
			this.body = newBody;
		},
		undo(): number | null {
			const node = tree.undo();
			if (!node) return null;
			for (let i = node.entries.length - 1; i >= 0; i--)
				this.body = applyBack(this.body, node.entries[i]!);
			return node.cursorBefore;
		},
		redo(): number | null {
			const node = tree.redo();
			if (!node) return null;
			for (const e of node.entries) this.body = applyForward(this.body, e);
			return node.cursorAfter;
		}
	};
}

describe('UndoTree', () => {
	it('starts at the root: nothing to undo or redo', () => {
		const t = new UndoTree();
		expect(t.undo()).toBeNull();
		expect(t.redo()).toBeNull();
		expect(t.seqCur).toBe(0);
	});

	it('undo/redo walk a linear history and restore each state', () => {
		const h = harness('v0');
		h.edit('v0\nv1');
		h.edit('v0\nv1\nv2');
		expect(h.tree.seqCur).toBe(2);

		h.undo();
		expect(h.body).toBe('v0\nv1');
		expect(h.tree.seqCur).toBe(1);
		h.undo();
		expect(h.body).toBe('v0');
		expect(h.tree.seqCur).toBe(0);
		expect(h.undo()).toBeNull();

		h.redo();
		expect(h.body).toBe('v0\nv1');
		h.redo();
		expect(h.body).toBe('v0\nv1\nv2');
		expect(h.redo()).toBeNull();
	});

	it('a new change after undo creates a BRANCH; the old future is kept', () => {
		const h = harness('base');
		h.edit('base\nB');
		h.undo();
		h.edit('base\nC');

		const root = h.tree.root;
		expect(root.children.map((n) => n.seq)).toEqual([1, 2]);
		expect(root.curChild).toBe(1);
		expect(h.tree.seqCur).toBe(2);

		h.undo();
		expect(h.body).toBe('base');
		h.redo();
		expect(h.body).toBe('base\nC');
	});

	it('seq numbers are never reused across branches (b_u_seq_last)', () => {
		const h = harness('x');
		h.edit('x\n1');
		h.undo();
		h.edit('x\n2');
		h.undo();
		h.edit('x\n3');
		expect(h.tree.seqLast).toBe(3);
		expect(h.tree.root.children.map((n) => n.seq)).toEqual([1, 2, 3]);
	});

	it('undoing back through a branch point re-aims redo at the path taken', () => {
		const h = harness('base');
		h.edit('base\nB');
		h.undo();
		h.edit('base\nC');
		h.undo();
		expect(h.tree.root.curChild).toBe(1);
		h.redo();
		expect(h.body).toBe('base\nC');
	});

	it('branches can fork below the root too', () => {
		const h = harness('a');
		h.edit('a\nb');
		h.edit('a\nb\nc');
		h.undo();
		h.edit('a\nb\nd');
		const n1 = h.tree.root.children[0]!;
		expect(n1.children.map((n) => n.seq)).toEqual([2, 3]);
		expect(n1.curChild).toBe(1);

		h.undo();
		h.undo();
		expect(h.body).toBe('a');
		h.redo();
		h.redo();
		expect(h.body).toBe('a\nb\nd');
	});

	it('restores the recorded cursor stops (uh_cursor)', () => {
		const h = harness('p\n\nq');
		h.edit('p\n\nq\nr', 1, 2);
		expect(h.undo()).toBe(1);
		expect(h.redo()).toBe(2);
	});

	it('applies multi-entry nodes in order (redo) and reverse order (undo)', () => {
		const e1: UndoEntry = { top: 0, oldLines: ['a'], newLines: ['A'] };
		const e2: UndoEntry = { top: 2, oldLines: ['c'], newLines: ['C1', 'C2'] };
		const t = new UndoTree();
		t.commit([e1, e2], 0, 0);

		let body = 'a\nb\nc';
		for (const e of [e1, e2]) body = applyForward(body, e);
		expect(body).toBe('A\nb\nC1\nC2');

		const node = t.undo()!;
		for (let i = node.entries.length - 1; i >= 0; i--) body = applyBack(body, node.entries[i]!);
		expect(body).toBe('a\nb\nc');
	});

	it('deltas only store changed lines, not the whole document', () => {
		const big = Array.from({ length: 10_000 }, (_, i) => `line ${i}`).join('\n');
		const edited = big.replace('line 5000', 'line 5000 edited');
		const e = diffBodies(big, edited)!;
		expect(e.oldLines).toEqual(['line 5000']);
		expect(e.newLines).toEqual(['line 5000 edited']);
	});
});
