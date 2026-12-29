import * as Y from 'yjs';

import { imageLine } from './name';

/** A longer line isn't tested, so that a typed character costs the same in a
    note of any length. */
const LINE_MAX = 4096;

const textOf = (item: Y.Item): string | null =>
	!item.deleted && item.content instanceof Y.ContentString ? item.content.str : null;

/** The text between `item` and the line break on one side of it. Null for a
    line over the limit. */
function beside(item: Y.Item, side: 'left' | 'right'): string | null {
	let out = '';
	let steps = 0;
	for (let at = item[side]; at !== null; at = at[side]) {
		if (++steps > LINE_MAX || out.length >= LINE_MAX) return null;
		const whole = textOf(at);
		if (whole === null) continue;
		const room = LINE_MAX - out.length;
		const str = side === 'left' ? whole.slice(-room) : whole.slice(0, room);
		const br = side === 'left' ? str.lastIndexOf('\n') : str.indexOf('\n');
		if (br >= 0) return side === 'left' ? str.slice(br + 1) + out : out + str.slice(0, br);
		if (str.length < whole.length) return null;
		out = side === 'left' ? str + out : out + str;
	}
	return out;
}

function* linesOf(item: Y.Item, str: string): Generator<string> {
	const parts = str.split('\n');
	for (const [i, part] of parts.entries()) {
		// A line break is in neither of its two lines.
		if (part === '' || part.length > LINE_MAX) continue;
		const left = i === 0 ? beside(item, 'left') : '';
		const right = i === parts.length - 1 ? beside(item, 'right') : '';
		if (left !== null && right !== null) yield left + part + right;
	}
}

/**
 * The names of the image lines that have, after the transaction, a character
 * that the transaction inserted. Call it from an observer of `text`, which
 * runs before Yjs merges the items that the transaction added.
 */
export function linesPut(txn: Y.Transaction, text: Y.Text): string[] {
	const names = new Set<string>();
	for (const [client, clock] of txn.afterState) {
		const from = txn.beforeState.get(client) ?? 0;
		const structs = clock > from ? txn.doc.store.clients.get(client) : undefined;
		if (!structs) continue;
		for (let i = Y.findIndexSS(structs, from); i < structs.length; i++) {
			const item = structs[i];
			const str = item instanceof Y.Item && item.parent === text ? textOf(item) : null;
			if (!(item instanceof Y.Item) || str === null) continue;
			for (const line of linesOf(item, str)) {
				const name = line.startsWith('![') ? imageLine(line)?.name : undefined;
				if (name !== undefined) names.add(name);
			}
		}
	}
	return [...names];
}
