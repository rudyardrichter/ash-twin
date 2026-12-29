import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { linesPut } from './lines';
import { hasImageLine, imageNames, newImageNames } from './name';

const A = `${'a'.repeat(32)}-4x2.png`;
const B = `${'b'.repeat(32)}-8x8.webp`;
const line = (name: string, alt = '') => `![${alt}](${name})`;

function docOf(body: string): Y.Doc {
	const doc = new Y.Doc();
	doc.getText('content').insert(0, body);
	return doc;
}

function put(doc: Y.Doc, change: (text: Y.Text) => void): string[] {
	const text = doc.getText('content');
	let names: string[] | null = null;
	const see = (_ev: Y.YTextEvent, txn: Y.Transaction) => (names = linesPut(txn, text));
	text.observe(see);
	doc.transact(() => change(text));
	text.unobserve(see);
	return names ?? [];
}

describe('the image lines of a body', () => {
	it('are the lines that are an image line and nothing else', () => {
		const body = `one\n${line(A)}\n  ${line(B)}\ntext ${line(B)}\n${line(A, 'again')}  `;
		expect([...imageNames(body)]).toEqual([A]);
		expect(hasImageLine(body, A)).toBe(true);
		expect(hasImageLine(body, B)).toBe(false);
	});

	it('that a body has and its base does not', () => {
		expect(newImageNames(`x\n${line(A)}`, `${line(B)}\nx\n${line(A)}`)).toEqual([B]);
		expect(newImageNames(line(A), `moved\n${line(A)}`)).toEqual([]);
		expect(newImageNames(line(A), 'gone')).toEqual([]);
	});
});

describe('a transaction that puts text into an image line', () => {
	it('passes for a line that it inserts whole', () => {
		const doc = docOf('one\n\nthree');
		expect(put(doc, (t) => t.insert(4, line(A)))).toEqual([A]);
	});

	it('passes for the character that makes a line an image line', () => {
		const whole = line(A);
		const doc = docOf(`one\n${whole.slice(0, -1)}\nthree`);
		expect(put(doc, (t) => t.insert(4 + whole.length - 1, ')'))).toEqual([A]);
	});

	it('passes for an edit of the words in an image line', () => {
		const doc = docOf(`one\n${line(A)}\nthree`);
		expect(put(doc, (t) => t.insert(4 + 2, 'a tide table'))).toEqual([A]);
	});

	it('passes for each image line of a paste of several lines', () => {
		const doc = docOf('one\nthree');
		const pasted = `two\n${line(A)}\nwords\n${line(B)}\n`;
		expect(put(doc, (t) => t.insert(4, pasted)).sort()).toEqual([A, B]);
	});

	it('passes for the first and the last line of an insert, with the text beside them', () => {
		const a = line(A);
		const b = line(B);
		const doc = docOf(`${a.slice(0, 5)}${b.slice(5)}`);
		expect(put(doc, (t) => t.insert(5, `${a.slice(5)}\nmiddle\n${b.slice(0, 5)}`)).sort()).toEqual([
			A,
			B
		]);
	});

	it('passes for two inserts of one transaction in two lines', () => {
		const doc = docOf(`${line(A)}\nwords\n${line(B)}`);
		const names = put(doc, (t) => {
			t.insert(2, 'x');
			t.insert(t.length - 1 - B.length - 2, 'y');
		});
		expect(names.sort()).toEqual([A, B]);
	});

	it('passes for an undo that brings an image line back', () => {
		const doc = docOf(`one\n${line(A)}\nthree`);
		const text = doc.getText('content');
		const undo = new Y.UndoManager(text);
		text.delete(4, line(A).length + 1);
		expect(text.toString()).toBe('one\nthree');
		let names: string[] = [];
		const see = (_ev: Y.YTextEvent, txn: Y.Transaction) => (names = linesPut(txn, text));
		text.observe(see);
		undo.undo();
		text.unobserve(see);
		expect(text.toString()).toBe(`one\n${line(A)}\nthree`);
		expect(names).toEqual([A]);
	});

	it('reads a line through text that was deleted and through text of another client', () => {
		const whole = line(A);
		const doc = docOf(`one\n${whole.slice(0, 10)}`);
		const text = doc.getText('content');
		text.insert(text.length, 'typo');
		text.delete(text.length - 4, 4);
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
		other.getText('content').insert(text.length, `${whole.slice(11)}\nthree`);
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
		expect(text.toString()).toBe(`one\n${whole.slice(0, 10)}${whole.slice(11)}\nthree`);
		expect(put(doc, (t) => t.insert(4 + 10, whole[10]!))).toEqual([A]);
	});
});

describe('a transaction that puts no text into an image line', () => {
	it('does not pass for a line break before or after an image line', () => {
		const doc = docOf(`one\n${line(A)}\nthree`);
		expect(put(doc, (t) => t.insert(4 + line(A).length, '\n'))).toEqual([]);
		expect(put(doc, (t) => t.insert(4, '\n'))).toEqual([]);
		expect(put(doc, (t) => t.insert(4, '\n\n\n'))).toEqual([]);
	});

	it('does not pass for text in another line', () => {
		const doc = docOf(`one\n${line(A)}\nthree`);
		expect(put(doc, (t) => t.insert(1, 'xyz'))).toEqual([]);
		expect(put(doc, (t) => t.insert(t.length, '\nfour'))).toEqual([]);
	});

	it('does not pass for a delete, also one that leaves an image line', () => {
		const doc = docOf(`one\nx${line(A)}\nthree`);
		expect(put(doc, (t) => t.delete(4, 1))).toEqual([]);
		expect(doc.getText('content').toString()).toBe(`one\n${line(A)}\nthree`);
	});

	it('does not pass for text that it inserts and deletes again', () => {
		const doc = docOf('one\n\nthree');
		const names = put(doc, (t) => {
			t.insert(4, line(A));
			t.delete(4, line(A).length);
		});
		expect(names).toEqual([]);
	});

	it('does not pass for text that makes a line no image line', () => {
		const doc = docOf(`one\n${line(A)}\nthree`);
		expect(put(doc, (t) => t.insert(4, 'see '))).toEqual([]);
	});

	it('does not test a line over the limit', () => {
		const long = 'x'.repeat(5000);
		const doc = docOf(`${long}\n${line(A, long)}\nthree`);
		expect(put(doc, (t) => t.insert(long.length + 3, 'y'))).toEqual([]);
		const short = docOf(`${long}\n${line(A, 'x'.repeat(3000))}\nthree`);
		expect(put(short, (t) => t.insert(long.length + 3, 'y'))).toEqual([A]);
	});
});
