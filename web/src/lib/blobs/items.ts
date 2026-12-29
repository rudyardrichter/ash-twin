import {
	change,
	items,
	itemsNow,
	oldBytes,
	oldCount,
	oldDelete,
	oldNames,
	readItems,
	type Answers,
	type Item
} from './images-db';

export type { Answers, Item } from './images-db';

type Bytes = Uint8Array<ArrayBuffer>;

const fresh = (name: string): Item => ({
	name,
	made: Date.now() + Math.random(),
	count: 0,
	bytes: false,
	notes: {},
	server: false,
	done: false,
	old: false
});

const NOTHING = [undefined, undefined] as const;

/**
 * Whether the item can be deleted. For an item with bytes, only once the
 * server has the image, plain or encrypted.
 */
export function spent(item: Item): boolean {
	if (Object.keys(item.notes).length > 0 || (item.old && !item.server)) return false;
	return !item.bytes || item.server || item.done;
}

/** What a paste wrote, for its undo. */
export interface Pasted {
	name: string;
	note: string;
	time: number;
	/** The item's count after the paste. */
	count: number;
	before: Answers | null;
	hadBytes: boolean;
}

/**
 * `plain` is whether the device has the note as one that takes plain images.
 * The time has a random part below a millisecond, so `unpasted` only matches
 * its own paste.
 */
export function pasted(
	name: string,
	bytes: Bytes,
	note: string,
	plain: boolean,
	time = Date.now() + Math.random()
): Promise<Pasted> {
	return change(name, (was, io) => {
		const item = was ?? fresh(name);
		if (!item.bytes) io.putBytes(bytes);
		const next: Item = {
			...item,
			bytes: true,
			count: item.count + 1,
			notes: { ...item.notes, [note]: { pasted: time, plain, deleted: null } }
		};
		const before = item.notes[note] ?? null;
		return [next, { name, note, time, count: next.count, before, hadBytes: item.bytes }];
	});
}

/** Undoes the write of a paste that inserted no line. */
export function unpasted(p: Pasted): Promise<void> {
	return change(p.name, (item, io) => {
		const now = item?.notes[p.note];
		if (!item || now?.pasted !== p.time) return NOTHING;
		const notes = { ...item.notes };
		if (p.before)
			notes[p.note] = {
				pasted: p.before.pasted,
				plain: p.before.plain && now.plain,
				deleted: now.deleted ?? p.before.deleted
			};
		else delete notes[p.note];
		const drop = !p.hadBytes && item.count === p.count;
		if (drop) io.dropBytes();
		const next: Item = { ...item, notes, bytes: item.bytes && !drop, count: item.count + 1 };
		return [!next.bytes && Object.keys(notes).length === 0 ? null : next, undefined];
	});
}

/**
 * A line that the person's typing put into a note that doesn't take plain
 * images. The write doesn't depend on whether the device has a copy of the
 * image; a pass that follows fetches the note's row, and the server must not
 * learn from that fetch what the device has. True when an item got the note.
 */
export async function lined(names: Iterable<string>, note: string): Promise<boolean> {
	let wrote = false;
	for (const name of new Set(names))
		wrote =
			(await change(name, (was) => {
				if (was?.notes[note]) return [undefined, false] as const;
				const item = was ?? fresh(name);
				const notes = { ...item.notes, [note]: { pasted: null, plain: false, deleted: null } };
				return [{ ...item, count: item.count + 1, notes }, true] as const;
			})) || wrote;
	return wrote;
}

/**
 * The person deleted the note on this device. A pass then fetches no row for
 * it, so no row that a malicious server forges gets an image of it. True
 * when an item has the note.
 */
export async function deletedHere(note: string, listed: boolean): Promise<boolean> {
	const having = (await readItems()).filter((item) => item.notes[note]);
	for (const { name } of having)
		await change(name, (item) => {
			const answers = item?.notes[note];
			if (!item || !answers) return NOTHING;
			const deleted = answers.deleted ?? { listed };
			const notes = { ...item.notes, [note]: { ...answers, deleted } };
			return [{ ...item, count: item.count + 1, notes }, undefined];
		});
	return having.length > 0;
}

export async function unplain(stricter: (note: string) => boolean): Promise<void> {
	const all = itemsNow() ?? (await items());
	for (const item of [...all.values()]) {
		const hit = Object.keys(item.notes).filter((n) => item.notes[n]!.plain && stricter(n));
		if (hit.length === 0) continue;
		await change(item.name, (was) => {
			if (!was) return NOTHING;
			const notes = { ...was.notes };
			for (const n of hit) if (notes[n]?.plain) notes[n] = { ...notes[n], plain: false };
			const changed = hit.some((n) => notes[n] !== was.notes[n]);
			return changed ? [{ ...was, notes, count: was.count + 1 }, undefined] : NOTHING;
		});
	}
}

/** Moves the rows that a build before this one left. If a page closes between
    the write of an item and the delete of its row, the next page load moves
    the row again. */
export async function moveOld(): Promise<number> {
	const names = await oldNames();
	for (const name of names) {
		const bytes = await oldBytes(name);
		if (bytes)
			await change(name, (was, io) => {
				const item = was ?? fresh(name);
				if (!item.bytes) io.putBytes(bytes);
				return [{ ...item, bytes: true, old: true, count: item.count + 1 }, undefined];
			});
		await oldDelete(name);
	}
	return names.length;
}

/** The item as a pass read it when it began on a note. */
export interface Seen {
	made: number;
	count: number;
}

export const seenOf = (item: Item): Seen => ({ made: item.made, count: item.count });

const same = (item: Item, seen: Seen) => item.made === seen.made && item.count === seen.count;

/** `moved`: a write that no pass made came in between, and the pass begins on
    the note again. */
export type Taken = 'out' | 'moved' | 'none';

/**
 * A pass has no more to do for the note. With `done`, the device was done
 * with an encrypted note of the item; the item gets `done` even when another
 * write came in between.
 */
export function takeOut(name: string, note: string, seen: Seen, done = false): Promise<Taken> {
	return change<Taken>(name, (item) => {
		if (!item?.notes[note]) return [undefined, 'none'];
		const marked = done ? { ...item, done: true } : item;
		if (!same(item, seen)) return [done && !item.done ? marked : undefined, 'moved'];
		const notes = { ...marked.notes };
		delete notes[note];
		const next = { ...marked, notes };
		return [spent(next) ? null : next, 'out'];
	});
}

/** The server has the plain bytes. */
export function serverHas(name: string): Promise<void> {
	return change(name, (item) => {
		if (!item || item.server) return NOTHING;
		const next = { ...item, server: true };
		return [spent(next) ? null : next, undefined];
	});
}

/** A pass looked, and the device has the note as encrypted or as waiting to be
    encrypted. */
export function noPlain(name: string, note: string): Promise<void> {
	return change(name, (item) => {
		const answers = item?.notes[note];
		if (!item || !answers?.plain) return NOTHING;
		return [{ ...item, notes: { ...item.notes, [note]: { ...answers, plain: false } } }, undefined];
	});
}

/** Rejects when the outbox can't be read. */
export async function reaches(note: string): Promise<boolean> {
	return (await readItems()).some((item) => note in item.notes);
}

export async function unsentImages(): Promise<number> {
	const waiting = (await readItems()).filter(
		(item) => item.bytes && (Object.keys(item.notes).length > 0 || (item.old && !item.server))
	);
	return waiting.length + (await oldCount());
}
