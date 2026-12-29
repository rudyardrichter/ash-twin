import { afterEach, describe, expect, it } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { raiseMark, readMark, readRepair, writeRepair } from './mark';

let n = 0;
let open: IndexeddbPersistence[] = [];

async function tab(name: string): Promise<IndexeddbPersistence> {
	const idb = new IndexeddbPersistence(name, new Y.Doc());
	open.push(idb);
	await idb.whenSynced;
	return idb;
}

afterEach(async () => {
	for (const idb of open) await idb.destroy();
	open = [];
});

describe('the mark of a doc', () => {
	it('is null for a doc that never was on the log transport', async () => {
		const idb = await tab(`ashtwin:test:mark:${Date.now()}:${n++}`);
		expect(await readMark(idb)).toBeNull();
		expect(await readRepair(idb)).toBeNull();
	});

	it('is still there after a reload', async () => {
		const name = `ashtwin:test:mark:${Date.now()}:${n++}`;
		const first = await tab(name);
		await raiseMark(first, 7);
		await first.destroy();
		open = [];
		expect(await readMark(await tab(name))).toBe(7);
	});

	it('is not lowered by a second tab that writes a lower number', async () => {
		const name = `ashtwin:test:mark:${Date.now()}:${n++}`;
		const a = await tab(name);
		const b = await tab(name);
		await raiseMark(a, 7);
		await raiseMark(b, 3);
		expect(await readMark(a)).toBe(7);
		await Promise.all([raiseMark(a, 9), raiseMark(b, 8), raiseMark(a, -1)]);
		expect(await readMark(b)).toBe(9);
	});

	it('has the seq of a repair that could not end beside it', async () => {
		const idb = await tab(`ashtwin:test:mark:${Date.now()}:${n++}`);
		await raiseMark(idb, 4);
		await writeRepair(idb, 4);
		expect(await readRepair(idb)).toBe(4);
		expect(await readMark(idb)).toBe(4);
	});
});
