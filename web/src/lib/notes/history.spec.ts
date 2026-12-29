import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { EDIT, NoteHistory } from './history';

function setup(body: string) {
	const doc = new Y.Doc();
	const text = doc.getText('content');
	text.insert(0, body);
	const h = new NoteHistory(text);
	const edit = (fn: () => void) => doc.transact(fn, EDIT);
	const peer = (fn: () => void) => doc.transact(fn, 'peer');
	return { text, h, edit, peer };
}

const KEYS = 'keys';

function session(body: string) {
	const s = setup(body);
	s.h.um.addTrackedOrigin(KEYS);
	const own = new Y.UndoManager(s.text, { trackedOrigins: new Set([KEYS]), captureTimeout: 0 });
	const key = (fn: () => void) => s.text.doc!.transact(fn, KEYS);
	return { ...s, own, key };
}

type Session = ReturnType<typeof session>;
const del =
	(at: number, n = 1) =>
	(s: Session) =>
		s.key(() => s.text.delete(at, n));
const ins = (at: number, t: string) => (s: Session) => s.key(() => s.text.insert(at, t));
const peerDel =
	(at: number, n = 1) =>
	(s: Session) =>
		s.peer(() => s.text.delete(at, n));
const u = (s: Session) => void s.own.undo();
const redo = (s: Session) => void s.own.redo();

describe('NoteHistory', () => {
	it('undoes this device’s edit and leaves a peer’s', () => {
		const { text, h, edit, peer } = setup('one\ntwo');
		edit(() => text.insert(7, '!'));
		peer(() => text.insert(0, 'peer\n'));
		expect(h.walk('undo')).not.toBeNull();
		expect(text.toString()).toBe('peer\none\ntwo');
		expect(h.walk('undo')).toBeNull();
	});

	it('finds its edit where a peer’s line above moved it', () => {
		const { text, h, edit, peer } = setup('intro\n\nlast');
		edit(() => text.insert(0, '## '));
		h.step();
		peer(() => text.insert(0, 'peer\n\n'));
		const w = h.walk('undo')!;
		expect(text.toString()).toBe('peer\n\nintro\n\nlast');
		expect(w.edits[0]?.at).toBe(6);
	});

	it('splits steps at step(), and keeps a whole step until the next', () => {
		const { text, h, edit } = setup('');
		h.step(true);
		edit(() => text.insert(0, 'a'));
		edit(() => text.insert(1, 'b'));
		h.step();
		edit(() => text.insert(2, 'c'));
		h.walk('undo');
		expect(text.toString()).toBe('ab');
		h.walk('undo');
		expect(text.toString()).toBe('');
	});

	it('lands the caret where the step noted it, both ways', () => {
		const { text, h, edit } = setup('intro para');
		const before = h.anchor(3);
		edit(() => text.insert(0, '## '));
		h.mark({ before, after: 6 });
		expect(h.walk('undo')?.caret).toBe(3);
		expect(h.walk('redo')?.caret).toBe(6);
	});

	it("takes back an abandoned visit and doesn't leave a redo of it", () => {
		const { text, h, edit } = setup('- a');
		h.step(true);
		edit(() => text.insert(3, '\n- typed'));
		h.discard();
		expect(text.toString()).toBe('- a');
		expect(h.canRedo).toBe(false);
	});

	it('takes back nothing older when the visit changed nothing', () => {
		const { text, h, edit, peer } = setup('- a');
		edit(() => text.insert(3, '\n- older'));
		h.step(true);
		edit(() => text.insert(text.length, '\n- typed'));
		peer(() => text.delete(text.length - 8, 8));
		h.discard();
		expect(text.toString()).toBe('- a\n- older');
		h.walk('undo');
		expect(text.toString()).toBe('- a');
	});

	it('discards nothing outside a whole visit', () => {
		const { text, h, edit } = setup('- a');
		h.step();
		edit(() => text.insert(3, '!'));
		h.discard();
		expect(text.toString()).toBe('- a!');
	});

	it('gives a step’s splices on the text before it, which replay it', () => {
		const { text, h, edit } = setup('1. alpha\n2. beta');
		h.step(true);
		edit(() => text.insert(8, '!'));
		edit(() => text.insert(9, '\n- x'));
		edit(() => {
			text.delete(14, 1);
			text.insert(14, '3');
		});
		const was = text.toString();
		const w = h.walk('undo')!;
		const replayed = w.edits.reduceRight(
			(t, s) => t.slice(0, s.at) + s.insert + t.slice(s.at + s.del),
			was
		);
		expect(replayed).toBe(w.text);
		expect(w.edits).toEqual([
			{ at: 8, del: 5, insert: '' },
			{ at: 14, del: 1, insert: '2' }
		]);
	});

	it('leaves out text a step puts back as it was', () => {
		const { text, h, edit } = setup('- a\n  cont\n  - kid');
		h.step(true);
		edit(() => text.delete(3, 3));
		edit(() => text.insert(3, '\n  '));
		edit(() => text.insert(10, '!'));
		const w = h.walk('undo')!;
		expect(w.text).toBe('- a\n  cont\n  - kid');
		expect(w.edits).toEqual([{ at: 10, del: 1, insert: '' }]);
		expect(w.end).toBe(10);
	});

	it('notes the folds a step took', () => {
		const { text, h, edit } = setup('- p\n  - c');
		edit(() => text.delete(0, 9));
		h.mark({ closed: [0] });
		expect(h.walk('undo')?.closed).toEqual([0]);
	});
});

describe('NoteHistory under an editor with its own undo', () => {
	it.each([
		['x u', [del(0), u], 'alpha one'],
		['x dw u', [del(0), del(0, 5), u], 'lpha one'],
		['x u redo', [del(0), u, redo], 'lpha one'],
		['x u x', [del(0), u, del(0)], 'lpha one'],
		['dw u, then x in the word it put back', [del(0, 6), u, del(1)], 'apha one'],
		['type x u u', [ins(0, 'z'), del(1), u, u], 'alpha one'],
		['type u redo', [ins(0, 'z'), u, redo], 'zalpha one'],
		['type x u', [ins(9, '!'), del(0), u], 'alpha one!']
	])('a visit of %s is one step, both ways', (_, keys, after) => {
		const s = session('alpha one');
		s.h.step(true);
		for (const k of keys) k(s);
		s.own.destroy();
		s.h.step();
		expect(s.text.toString()).toBe(after);
		const same = after === 'alpha one';
		expect(s.h.walk('undo') === null).toBe(same);
		expect(s.text.toString()).toBe('alpha one');
		expect(s.h.walk('redo') === null).toBe(same);
		expect(s.text.toString()).toBe(after);
		s.h.walk('undo');
		expect(s.text.toString()).toBe('alpha one');
	});

	it('goes past visits that changed nothing, to the step before them', () => {
		const s = session('alpha one');
		s.edit(() => s.text.insert(9, '!'));
		for (const keys of [
			[del(0), u],
			[ins(0, 'z'), u]
		]) {
			s.h.step(true);
			for (const k of keys) k(s);
			s.h.step();
		}
		expect(s.text.toString()).toBe('alpha one!');
		expect(s.h.walk('undo')?.edits).toEqual([{ at: 9, del: 1, insert: '' }]);
		expect(s.h.walk('redo')?.text).toBe('alpha one!');
	});

	it('leaves a peer’s text where the visit put its own back', () => {
		const s = session('alpha one');
		s.h.step(true);
		del(0)(s);
		s.peer(() => s.text.insert(8, 'P'));
		u(s);
		ins(0, '!')(s);
		expect(s.text.toString()).toBe('!alpha oneP');
		s.h.walk('undo');
		expect(s.text.toString()).toBe('alpha oneP');
	});

	it.each([
		['a letter the visit put back', [del(0), u, peerDel(0)], 'lpha one'],
		['that letter, when the visit also typed', [del(0), u, ins(9, '!'), peerDel(0)], 'lpha one'],
		['a letter put back twice', [del(0), u, del(0), u, peerDel(0)], 'lpha one'],
		['letters of a word put back', [del(0, 6), u, ins(9, '!'), peerDel(1, 2)], 'aha one'],
		[
			'letters next to one the visit then deleted',
			[del(0, 6), u, peerDel(0, 2), del(0)],
			'pha one'
		],
		[
			'a letter between two the visit then deleted',
			[del(0, 6), u, peerDel(1), del(0), del(0)],
			'apha one'
		]
	])('leaves gone what a peer deleted: %s', (_, keys, back) => {
		const s = session('alpha one');
		s.h.step(true);
		for (const k of keys) k(s);
		s.h.step();
		s.h.walk('undo');
		expect(s.text.toString()).toBe(back);
	});

	it.each([[[del(0), u]], [[ins(0, 'z'), del(1), u, del(3, 2)]]])(
		'takes back an abandoned visit that undid its own deletion',
		(keys) => {
			const s = session('alpha one');
			s.h.step(true);
			for (const k of keys) k(s);
			s.h.discard();
			expect(s.text.toString()).toBe('alpha one');
		}
	);

	it('walks any visit back to its start, less what a peer deleted', () => {
		let seed = 3;
		const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const body = 'abcdefghi';
		for (let run = 0; run < 400; run++) {
			const s = session(body);
			const gone = new Set<string>();
			let typed = 0x100;
			s.h.step(true);
			for (let n = 0; n < 14; n++) {
				const at = rnd(s.text.length + 1);
				const left = s.text.length - at;
				const k = rnd(8);
				if (k === 0) u(s);
				else if (k === 1) redo(s);
				else if (k === 2 && left) {
					const len = 1 + rnd(Math.min(left, 3));
					for (const ch of s.text.toString().slice(at, at + len)) gone.add(ch);
					peerDel(at, len)(s);
				} else if (k < 5 && left) del(at, 1 + rnd(left))(s);
				else ins(at, String.fromCharCode(typed++))(s);
			}
			s.own.destroy();
			s.h.step();
			const end = s.text.toString();
			const start = [...body].filter((ch) => !gone.has(ch)).join('');
			for (const want of [start, end, start]) {
				s.h.walk(want === end ? 'redo' : 'undo');
				expect([run, s.text.toString()]).toEqual([run, want]);
			}
		}
	});

	it('walks any session back and forward, text for text', () => {
		let seed = 7;
		const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		for (let run = 0; run < 400; run++) {
			const s = session('alpha one');
			const texts = [s.text.toString()];
			const stop = () => {
				s.h.step();
				if (s.text.toString() !== texts.at(-1)) texts.push(s.text.toString());
			};
			const visit = run % 2 === 1;
			if (visit) s.h.step(true);
			for (let n = 0; n < 14; n++) {
				const at = rnd(s.text.length + 1);
				const left = s.text.length - at;
				const k = rnd(7);
				if (k === 0) u(s);
				else if (k === 1) redo(s);
				else if (k === 2 && !visit) stop();
				else if (k < 5 && left) del(at, 1 + rnd(left))(s);
				else ins(at, 'xyz'.slice(rnd(3)))(s);
			}
			s.own.destroy();
			stop();
			const walked = (dir: 'undo' | 'redo') => s.h.walk(dir)?.text ?? null;
			const back = texts.slice(0, -1).reverse();
			for (const [dir, wants] of [
				['undo', back],
				['redo', texts.slice(1)],
				['undo', back]
			] as const)
				expect([run, dir, [...wants, null].map(() => walked(dir))]).toEqual([
					run,
					dir,
					[...wants, null]
				]);
		}
	});
});
