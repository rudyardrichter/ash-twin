// The mark of a note's doc: the highest seq of the note's encrypted log that
// this device applied or posted. A proof that the note left its log only
// passes at or above the mark, so the proof of an earlier share doesn't.

import type { IndexeddbPersistence } from 'y-indexeddb';

const STORE = 'custom';
const MARK = 'encrypted';
/** The row's seq at a stale-head repair that couldn't end in a snapshot. */
const REPAIR = 'repair';

async function read(idb: IndexeddbPersistence, key: string): Promise<number | null> {
	const value: unknown = await idb.get(key);
	return typeof value === 'number' ? value : null;
}

/** Null for a doc that never was on the log transport on this device. */
export function readMark(idb: IndexeddbPersistence): Promise<number | null> {
	return read(idb, MARK);
}

/** One transaction reads and writes, so a second tab with a lower number
    doesn't lower the mark. */
export async function raiseMark(idb: IndexeddbPersistence, seq: number): Promise<void> {
	const db = await idb._db;
	await new Promise<void>((resolve, reject) => {
		const txn = db.transaction(STORE, 'readwrite');
		const store = txn.objectStore(STORE);
		const was = store.get(MARK);
		was.onsuccess = () => {
			if (typeof was.result !== 'number' || was.result < seq) store.put(seq, MARK);
		};
		txn.oncomplete = () => resolve();
		txn.onabort = () => reject(txn.error ?? new Error('the mark was not written'));
	});
}

export function readRepair(idb: IndexeddbPersistence): Promise<number | null> {
	return read(idb, REPAIR);
}

export async function writeRepair(idb: IndexeddbPersistence, seq: number): Promise<void> {
	await idb.set(REPAIR, seq);
}
