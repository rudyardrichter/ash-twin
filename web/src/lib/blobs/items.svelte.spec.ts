// Real IndexedDB; a change of an item resolves when its transaction
// completes, which a fake store can't give.

import { beforeEach, describe, expect, it } from 'vitest';

import { image, itemBytes, oldRow, wipeImages, type Image } from './blob-testing';
import { IMAGES_DB, items, oldCount, onItems, readItem, readItems, type Item } from './images-db';
import {
	deletedHere,
	lined,
	moveOld,
	noPlain,
	pasted,
	reaches,
	seenOf,
	serverHas,
	spent,
	takeOut,
	unpasted,
	unplain,
	unsentImages
} from './items';

let img: Image;
let n = 0;

beforeEach(async () => {
	await wipeImages();
	img = await image(`items-${n++}`);
});

const item = async (): Promise<Item> => {
	const found = await readItem(img.name);
	if (!found) throw new Error('the outbox has no item of the image');
	return found;
};

/** A write as another tab makes it, over a connection of its own. */
function elsewhere(next: Item): Promise<void> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(IMAGES_DB, 1);
		req.onerror = () => reject(req.error);
		req.onsuccess = () => {
			const db = req.result;
			const t = db.transaction('outbox', 'readwrite');
			t.objectStore('outbox').put(next);
			t.oncomplete = () => {
				db.close();
				resolve();
			};
			t.onerror = () => reject(t.error);
		};
	});
}

describe('a paste', () => {
	it('writes the bytes and the note with its answers', async () => {
		const p = await pasted(img.name, img.bytes, 'n1', true, 1000);
		expect(await item()).toMatchObject({
			name: img.name,
			count: 1,
			bytes: true,
			notes: { n1: { pasted: 1000, plain: true, deleted: null } },
			server: false,
			done: false,
			old: false
		});
		expect(await itemBytes(img.name)).toEqual(img.bytes);
		expect(p).toMatchObject({ note: 'n1', time: 1000, count: 1, before: null, hadBytes: false });
	});

	it('writes its answers in place of the ones that the note had, also a delete', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await deletedHere('n1', true);
		const p = await pasted(img.name, img.bytes, 'n1', false, 2);
		expect((await item()).notes).toEqual({ n1: { pasted: 2, plain: false, deleted: null } });
		expect(p.before).toEqual({ pasted: 1, plain: true, deleted: { listed: true } });
		expect(p.hadBytes).toBe(true);
	});

	it('keeps the other notes of the item', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await pasted(img.name, img.bytes, 'n2', false, 2);
		expect(Object.keys((await item()).notes).sort()).toEqual(['n1', 'n2']);
	});

	it('gives each paste a time of its own', async () => {
		const a = await pasted(img.name, img.bytes, 'n1', true);
		const b = await pasted(img.name, img.bytes, 'n1', true);
		expect(a.time).not.toBe(b.time);
	});

	it('does not write over a paste of another note that runs beside it', async () => {
		await Promise.all([
			pasted(img.name, img.bytes, 'n1', true),
			pasted(img.name, img.bytes, 'n2', true),
			pasted(img.name, img.bytes, 'n3', false)
		]);
		expect(Object.keys((await item()).notes).sort()).toEqual(['n1', 'n2', 'n3']);
		expect((await item()).count).toBe(3);
	});
});

describe('the undo of a paste that inserted no line', () => {
	it('takes the note out, with the bytes, and deletes the item', async () => {
		await unpasted(await pasted(img.name, img.bytes, 'n1', true));
		expect(await readItem(img.name)).toBeUndefined();
		expect(await itemBytes(img.name)).toBeNull();
	});

	it('changes nothing after a later paste of the image into the note', async () => {
		const first = await pasted(img.name, img.bytes, 'n1', true, 1);
		await pasted(img.name, img.bytes, 'n1', true, 2);
		await unpasted(first);
		expect((await item()).notes).toEqual({ n1: { pasted: 2, plain: true, deleted: null } });
		expect((await item()).count).toBe(2);
	});

	it('puts back what the item had for the note', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await unpasted(await pasted(img.name, img.bytes, 'n1', true, 2));
		expect((await item()).notes).toEqual({ n1: { pasted: 1, plain: true, deleted: null } });
		expect((await item()).bytes).toBe(true);
	});

	it('does not write a yes for "goes plain" that the note does not have now', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		const second = await pasted(img.name, img.bytes, 'n1', true, 2);
		await unplain((note) => note === 'n1');
		await unpasted(second);
		expect((await item()).notes.n1).toEqual({ pasted: 1, plain: false, deleted: null });
	});

	it('does not write a yes for "goes plain" that the note did not have before', async () => {
		await pasted(img.name, img.bytes, 'n1', false, 1);
		await unpasted(await pasted(img.name, img.bytes, 'n1', true, 2));
		expect((await item()).notes.n1).toEqual({ pasted: 1, plain: false, deleted: null });
	});

	it('keeps a delete that was written since the paste', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		const second = await pasted(img.name, img.bytes, 'n1', true, 2);
		await deletedHere('n1', false);
		await unpasted(second);
		expect((await item()).notes.n1).toEqual({ pasted: 1, plain: true, deleted: { listed: false } });
	});

	it('puts back the delete that the paste replaced', async () => {
		await lined([img.name], 'n1');
		await deletedHere('n1', true);
		await unpasted(await pasted(img.name, img.bytes, 'n1', false, 2));
		expect((await item()).notes.n1).toEqual({
			pasted: null,
			plain: false,
			deleted: { listed: true }
		});
	});

	it('takes the bytes out of an item that had none, and keeps its other note', async () => {
		await lined([img.name], 'n2');
		await unpasted(await pasted(img.name, img.bytes, 'n1', true));
		expect(await item()).toMatchObject({ bytes: false, notes: { n2: { pasted: null } } });
		expect((await item()).notes.n1).toBeUndefined();
		expect(await itemBytes(img.name)).toBeNull();
	});

	it('keeps the bytes that the item had before the paste', async () => {
		await pasted(img.name, img.bytes, 'n2', true);
		await unpasted(await pasted(img.name, img.bytes, 'n1', true));
		expect(await item()).toMatchObject({ bytes: true });
		expect(Object.keys((await item()).notes)).toEqual(['n2']);
		expect(await itemBytes(img.name)).toEqual(img.bytes);
	});

	it('keeps the bytes after a paste into another note in between', async () => {
		const first = await pasted(img.name, img.bytes, 'n1', true);
		await pasted(img.name, img.bytes, 'n2', true);
		await unpasted(first);
		expect(Object.keys((await item()).notes)).toEqual(['n2']);
		expect(await itemBytes(img.name)).toEqual(img.bytes);
	});

	it('keeps the bytes after the move of a row of the build before', async () => {
		const first = await pasted(img.name, img.bytes, 'n1', true);
		await oldRow(img);
		await moveOld();
		await unpasted(first);
		expect(await item()).toMatchObject({ bytes: true, old: true, notes: {} });
		expect(await itemBytes(img.name)).toEqual(img.bytes);
	});
});

describe('a line that the typing of the person puts into a note', () => {
	it('makes an item with no bytes, and the note as not pasted into', async () => {
		await lined([img.name], 'n1');
		expect(await item()).toMatchObject({
			bytes: false,
			count: 1,
			notes: { n1: { pasted: null, plain: false, deleted: null } }
		});
		expect(await itemBytes(img.name)).toBeNull();
	});

	it('keeps the answers of a note that the item has', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 7);
		await lined([img.name, img.name], 'n1');
		expect(await item()).toMatchObject({ count: 1, notes: { n1: { pasted: 7, plain: true } } });
	});

	it('gives an item with bytes and no note a note again', async () => {
		const p = await pasted(img.name, img.bytes, 'n1', false);
		expect(await takeOut(img.name, 'n1', { made: (await item()).made, count: p.count })).toBe(
			'out'
		);
		expect(await item()).toMatchObject({ bytes: true, notes: {} });
		await lined([img.name], 'n2');
		expect(await item()).toMatchObject({ bytes: true, notes: { n2: { pasted: null } } });
	});
});

describe('a delete of a note on this device', () => {
	it('writes the delete, with the list, into each item that has the note', async () => {
		const other = await image('another image');
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await pasted(other.name, other.bytes, 'n1', false, 2);
		await pasted(other.name, other.bytes, 'n2', false, 3);
		expect(await deletedHere('n1', true)).toBe(true);
		expect((await item()).notes.n1?.deleted).toEqual({ listed: true });
		const second = await readItem(other.name);
		expect(second?.notes.n1?.deleted).toEqual({ listed: true });
		expect(second?.notes.n2?.deleted).toBeNull();
		expect((await item()).count).toBe(2);
	});

	it('keeps what the first delete wrote', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await deletedHere('n1', true);
		await deletedHere('n1', false);
		expect((await item()).notes.n1?.deleted).toEqual({ listed: true });
	});

	it('answers false, and writes nothing, when no item has the note', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		expect(await deletedHere('n9', false)).toBe(false);
		expect((await item()).count).toBe(1);
	});
});

describe('a yes for "goes plain" that becomes a no', () => {
	it('outside a pass raises the count, once for an item', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await pasted(img.name, img.bytes, 'n2', true, 2);
		await pasted(img.name, img.bytes, 'n3', true, 3);
		await unplain((note) => note !== 'n3');
		const now = await item();
		expect([now.notes.n1?.plain, now.notes.n2?.plain, now.notes.n3?.plain]).toEqual([
			false,
			false,
			true
		]);
		expect(now.count).toBe(4);
		await unplain((note) => note !== 'n3');
		expect((await item()).count).toBe(4);
	});

	it('in a pass raises no count', async () => {
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await noPlain(img.name, 'n1');
		expect(await item()).toMatchObject({ count: 1, notes: { n1: { pasted: 1, plain: false } } });
	});
});

describe('a pass that takes a note out', () => {
	it('deletes an item with no bytes and no note left', async () => {
		await lined([img.name], 'n1');
		expect(await takeOut(img.name, 'n1', seenOf(await item()))).toBe('out');
		expect(await readItem(img.name)).toBeUndefined();
	});

	it('keeps an item with bytes that the server has not taken', async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		expect(await takeOut(img.name, 'n1', seenOf(await item()))).toBe('out');
		expect(await item()).toMatchObject({ bytes: true, notes: {} });
		expect(await itemBytes(img.name)).toEqual(img.bytes);
	});

	it('deletes an item with its bytes when the server has the plain bytes', async () => {
		await pasted(img.name, img.bytes, 'n1', true);
		await serverHas(img.name);
		expect(await takeOut(img.name, 'n1', seenOf(await item()))).toBe('out');
		expect(await readItem(img.name)).toBeUndefined();
		expect(await itemBytes(img.name)).toBeNull();
	});

	it('deletes an item with its bytes when the device was done with an encrypted note', async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		expect(await takeOut(img.name, 'n1', seenOf(await item()), true)).toBe('out');
		expect(await readItem(img.name)).toBeUndefined();
		expect(await itemBytes(img.name)).toBeNull();
	});

	it('keeps the other notes, and the answer that the device was done', async () => {
		await pasted(img.name, img.bytes, 'n1', false);
		await pasted(img.name, img.bytes, 'n2', false);
		expect(await takeOut(img.name, 'n1', seenOf(await item()), true)).toBe('out');
		expect(await item()).toMatchObject({ done: true, bytes: true });
		expect(Object.keys((await item()).notes)).toEqual(['n2']);
	});

	it('does not take the note out after a paste in between', async () => {
		await pasted(img.name, img.bytes, 'n1', false, 1);
		const seen = seenOf(await item());
		await pasted(img.name, img.bytes, 'n1', false, 2);
		expect(await takeOut(img.name, 'n1', seen)).toBe('moved');
		expect((await item()).notes.n1?.pasted).toBe(2);
	});

	it('does not take the note out of an item that was deleted and made again', async () => {
		const first = await pasted(img.name, img.bytes, 'n1', false, 1);
		const seen = seenOf(await item());
		await unpasted(first);
		await pasted(img.name, img.bytes, 'n1', false, 2);
		expect((await item()).count).toBe(seen.count);
		expect(await takeOut(img.name, 'n1', seen)).toBe('moved');
		expect((await item()).notes.n1?.pasted).toBe(2);
	});

	it('records that the device was done also when the item moved', async () => {
		await pasted(img.name, img.bytes, 'n1', false, 1);
		const seen = seenOf(await item());
		await pasted(img.name, img.bytes, 'n2', false, 2);
		expect(await takeOut(img.name, 'n1', seen, true)).toBe('moved');
		expect(await item()).toMatchObject({ done: true, count: 2 });
		expect(Object.keys((await item()).notes).sort()).toEqual(['n1', 'n2']);
	});

	it('writes nothing when the item does not have the note', async () => {
		await pasted(img.name, img.bytes, 'n1', false, 1);
		expect(await takeOut(img.name, 'n7', seenOf(await item()), true)).toBe('none');
		expect(await item()).toMatchObject({ done: false, count: 1 });
		expect(await takeOut(`${'0'.repeat(32)}-1x1.png`, 'n1', { made: 1, count: 1 })).toBe('none');
		expect(await readItems()).toHaveLength(1);
	});
});

describe('an item with no note left to reach', () => {
	const base: Item = {
		name: 'x',
		made: 1,
		count: 1,
		bytes: true,
		notes: {},
		server: false,
		done: false,
		old: false
	};
	const answers = { pasted: 1, plain: true, deleted: null };

	it('is deleted with no bytes, or when the server has taken its image', () => {
		expect(spent({ ...base, bytes: false })).toBe(true);
		expect(spent({ ...base, server: true })).toBe(true);
		expect(spent({ ...base, done: true })).toBe(true);
	});

	it('stays with bytes that the server has not taken', () => {
		expect(spent(base)).toBe(false);
	});

	it('stays while it has a note', () => {
		expect(spent({ ...base, server: true, done: true, notes: { n1: answers } })).toBe(false);
		expect(spent({ ...base, bytes: false, notes: { n1: answers } })).toBe(false);
	});

	it('of the build before stays until its plain upload', () => {
		expect(spent({ ...base, old: true, done: true })).toBe(false);
		expect(spent({ ...base, old: true, server: true })).toBe(true);
	});
});

describe('the rows of the build before', () => {
	it('become items with the bytes, the answer and no note', async () => {
		const other = await image('second old row');
		await oldRow(img);
		await oldRow(other);
		expect(await moveOld()).toBe(2);
		for (const one of [img, other]) {
			expect(await readItem(one.name)).toMatchObject({
				bytes: true,
				old: true,
				notes: {},
				server: false,
				count: 1
			});
			expect(await itemBytes(one.name)).toEqual(one.bytes);
		}
		expect(await oldCount()).toBe(0);
	});

	it('keep the notes and the answers of an item that is there', async () => {
		await pasted(img.name, img.bytes, 'n1', false, 5);
		await oldRow(img);
		await moveOld();
		expect(await item()).toMatchObject({
			old: true,
			bytes: true,
			count: 2,
			notes: { n1: { pasted: 5, plain: false } }
		});
	});

	it('give their bytes to an item that had none', async () => {
		await lined([img.name], 'n1');
		await oldRow(img);
		await moveOld();
		expect(await item()).toMatchObject({ old: true, bytes: true, notes: { n1: { pasted: null } } });
		expect(await itemBytes(img.name)).toEqual(img.bytes);
	});

	it('move again when a page died between the two writes', async () => {
		await oldRow(img);
		await moveOld();
		await oldRow(img);
		expect(await moveOld()).toBe(1);
		expect(await readItems()).toHaveLength(1);
		expect(await item()).toMatchObject({ old: true, bytes: true, notes: {} });
		expect(await oldCount()).toBe(0);
	});

	it('are none where the old database is not there, and the move makes none', async () => {
		expect(await moveOld()).toBe(0);
		expect(await oldCount()).toBe(0);
		expect(await readItems()).toEqual([]);
	});

	it('are deleted with the write that the server has the plain bytes', async () => {
		await oldRow(img);
		await moveOld();
		await serverHas(img.name);
		expect(await readItem(img.name)).toBeUndefined();
		expect(await itemBytes(img.name)).toBeNull();
	});

	it('stay with a note to reach after that write', async () => {
		await pasted(img.name, img.bytes, 'n1', false, 5);
		await oldRow(img);
		await moveOld();
		await serverHas(img.name);
		expect(await item()).toMatchObject({ old: true, server: true, count: 2 });
	});
});

describe('the images that a sign-out would lose', () => {
	it('are the items with bytes and a note to reach', async () => {
		const lineOnly = await image('line only');
		const noNote = await image('no note');
		await pasted(img.name, img.bytes, 'n1', true);
		await lined([lineOnly.name], 'n1');
		const p = await pasted(noNote.name, noNote.bytes, 'n2', false);
		await takeOut(noNote.name, 'n2', { made: (await readItem(noNote.name))!.made, count: p.count });
		expect(await unsentImages()).toBe(1);
	});

	it('count the note that the person deleted here', async () => {
		await pasted(img.name, img.bytes, 'n1', true);
		await deletedHere('n1', false);
		expect(await unsentImages()).toBe(1);
	});

	it('count an item of the build before until its plain upload, and each old row', async () => {
		const still = await image('still in the old database');
		await oldRow(img);
		await moveOld();
		await oldRow(still);
		expect(await unsentImages()).toBe(2);
		await serverHas(img.name);
		expect(await unsentImages()).toBe(1);
	});
});

describe('whether an item has a note as one to reach', () => {
	it('is so for a paste and for a line, and not after the note is out', async () => {
		expect(await reaches('n1')).toBe(false);
		await lined([img.name], 'n1');
		expect(await reaches('n1')).toBe(true);
		await takeOut(img.name, 'n1', seenOf(await item()));
		expect(await reaches('n1')).toBe(false);
	});
});

describe("the tab's copy of the items", () => {
	it('follows each change of this tab', async () => {
		const all = await items();
		const told: [string, boolean][] = [];
		const stop = onItems((name, now) => told.push([name, now !== undefined]));
		const p = await pasted(img.name, img.bytes, 'n1', true);
		expect(all.get(img.name)?.notes.n1?.pasted).toBe(p.time);
		await unpasted(p);
		expect(all.has(img.name)).toBe(false);
		stop();
		expect(told).toEqual([
			[img.name, true],
			[img.name, false]
		]);
	});

	it('is not told of a change that wrote nothing', async () => {
		await pasted(img.name, img.bytes, 'n1', true);
		let told = 0;
		const stop = onItems(() => told++);
		await lined([img.name], 'n1');
		await noPlain(img.name, 'n9');
		stop();
		expect(told).toBe(0);
	});

	it('follows a change that another tab made', async () => {
		if (typeof BroadcastChannel !== 'function') return;
		const all = await items();
		await pasted(img.name, img.bytes, 'n1', true, 1);
		await elsewhere({ ...(await item()), count: 9 });
		expect(all.get(img.name)?.count).toBe(1);
		const other = new BroadcastChannel(IMAGES_DB);
		other.postMessage(img.name);
		await expect.poll(() => all.get(img.name)?.count).toBe(9);
		other.close();
	});
});
