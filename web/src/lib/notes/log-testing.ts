// Fakes for specs: the server's log of an encrypted note, which follows the
// rules of core/src/encrypted.rs, a device's user keys, and a doc on the log
// transport without a docs entry.

import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { base64, unbase64 } from '$lib/api/base64';
import { ApiError, type LogEntry, type LogPost, type Pulled, type Stored } from '$lib/api/client';
import { decrypt, encrypt, headKey, hkdfKey, keyId, keyIdOf, noteKey } from '$lib/keys/aead';
import { text, type Bytes } from '$lib/keys/encode';

import {
	LogTransport,
	type Head,
	type LogApi,
	type LogKeys,
	type LogNotice,
	type Stop,
	type UserKey
} from './log-transport';

const BLOB_MAX = 8 << 20;
const HEAD_MAX = 4 << 20;
const BODY_MAX = 24 << 20;
const MINTED = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** The bytes of standard base64 with padding. `atob` also decodes other forms, and the
    server rejects them. */
function strict(text: string | null): Uint8Array | null {
	const bytes = text === null ? null : unbase64(text);
	return bytes !== null && base64(bytes) === text ? bytes : null;
}

/** Only checks the shape, not the base64 of the values. */
function shaped(body: unknown): LogPost | null {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
	const { blob, edit, through, head, create, ...rest } = body as Record<string, unknown>;
	const known =
		Object.keys(rest).length === 0 && (create === undefined || typeof create === 'boolean');
	if (!known || typeof blob !== 'string') return null;
	const made = create === true ? { create } : {};
	if (typeof edit === 'boolean')
		return through == null && head == null ? { blob, edit, ...made } : null;
	if (edit != null || !Number.isSafeInteger(through) || typeof head !== 'string') return null;
	return { through: through as number, head, blob, ...made };
}

interface Row {
	encrypted: boolean;
	entries: LogEntry[];
	last: number;
	head: string | null;
	headSeq: number | null;
	/** Pushes with `edit`. */
	edits: number;
}

export type Call =
	| { kind: 'pull'; id: string; after: number; tag: string | null }
	| { kind: 'post'; id: string; post: LogPost };

export class FakeLog implements LogApi {
	readonly rows = new Map<string, Row>();
	readonly tombstones = new Set<string>();
	readonly calls: Call[] = [];
	/** The id of the person's newest user key. */
	newest: string | null = null;
	blobMax = BLOB_MAX;
	/** Runs before the server handles a request. A throw fails the request, and
	    a promise delays it until the promise settles. */
	before: ((call: Call) => void | Promise<void>) | null = null;

	constructor(readonly plain: (id: string) => boolean = () => false) {}

	get pulls(): Extract<Call, { kind: 'pull' }>[] {
		return this.calls.filter((c) => c.kind === 'pull');
	}

	get posts(): LogPost[] {
		return this.calls.filter((c) => c.kind === 'post').map((c) => c.post);
	}

	row(id: string): Row {
		const row = this.rows.get(id);
		if (!row) throw new Error(`the server has no note ${id}`);
		return row;
	}

	async pull(id: string, after: number, tag: string | null): Promise<Pulled> {
		const call: Call = { kind: 'pull', id, after, tag };
		this.calls.push(call);
		await this.before?.(call);
		return this.pullNow(id, after, tag);
	}

	async post(id: string, post: LogPost): Promise<Stored> {
		const call: Call = { kind: 'post', id, post };
		this.calls.push(call);
		await this.before?.(call);
		return this.postNow(id, post);
	}

	#noted(id: string): Row | undefined {
		const row = this.rows.get(id);
		if (row ? !row.encrypted : this.plain(id)) throw new ApiError(423, 'the note is not encrypted');
		return row;
	}

	pullNow(id: string, after: number, tag: string | null): Pulled {
		const from = Number.isInteger(after) && after >= 0 && strict(tag)?.length === 8;
		if (!from && !(after === -1 && tag === null))
			throw new ApiError(422, 'after is -1 with no tag, or a seq with its tag of 8 bytes');
		const row = this.#noted(id);
		if (!row) throw new ApiError(404, 'not found');
		if (after >= 0) {
			const now = row.entries.find((e) => e.seq === after)?.tag;
			if (after > row.last || (now !== undefined && now !== tag)) return { reset: true };
		}
		const entries = row.entries.filter((e) => e.seq > after).map((e) => ({ ...e }));
		return { seq: row.last, entries };
	}

	postNow(id: string, sent: LogPost): Stored {
		if (JSON.stringify(sent).length > BODY_MAX) throw new ApiError(413, 'the body is over 24 MiB');
		const post = shaped(sent);
		const snapshot = post && 'through' in post ? post : null;
		const blob = post && strict(post.blob);
		const head = snapshot && strict(snapshot.head);
		if (!post || !blob || (snapshot && !head))
			throw new ApiError(422, 'not an update and not a snapshot');
		const had = this.#noted(id);
		if (!had) {
			if (!post.create || !MINTED.test(id)) throw new ApiError(404, 'not found');
			if (this.tombstones.has(id)) throw new ApiError(410, 'a note with this id was deleted');
			if (!snapshot) throw new ApiError(404, 'not found');
		}
		if (blob.length > this.blobMax || (head && head.length > HEAD_MAX))
			throw new ApiError(413, 'a blob is at most 8 MiB and a head at most 4 MiB');
		const ids = [blob, ...(head ? [head] : [])].map(keyIdOf);
		if (ids.includes(null)) throw new ApiError(422, 'not an encrypted value');
		if (ids.some((k) => k !== this.newest))
			throw new ApiError(409, 'the value is not under your newest user key', { key: this.newest });
		const last = had?.last ?? -1;
		if (snapshot && snapshot.through !== last)
			throw new ApiError(409, 'the snapshot does not include the whole log', { seq: last });
		const row = had ?? {
			encrypted: true,
			entries: [],
			last: -1,
			head: null,
			headSeq: null,
			edits: 0
		};
		this.rows.set(id, row);
		const seq = last + 1;
		const tag = base64(crypto.getRandomValues(new Uint8Array(8)));
		if (snapshot) {
			row.entries = [];
			row.head = snapshot.head;
			row.headSeq = seq;
		} else if ('edit' in post && post.edit) row.edits++;
		row.entries.push({ seq, tag, through: snapshot ? snapshot.through : null, blob: post.blob });
		row.last = seq;
		return { seq, tag };
	}

	/** Drops every entry after `seq`, as a restore from backup does. */
	restore(id: string, seq: number): void {
		const row = this.row(id);
		row.entries = row.entries.filter((e) => e.seq <= seq);
		row.last = seq;
	}
}

export async function userKey(): Promise<UserKey> {
	const key = await hkdfKey(crypto.getRandomValues(new Uint8Array(32)));
	return { id: await keyId(key), key };
}

export class FakeKeys implements LogKeys {
	readonly have = new Map<string, CryptoKey>();
	/** Ids of the keys whose record the device has read. */
	readonly records = new Set<string>();
	/** The key that the device encrypts with, and null while it can't send. */
	now: UserKey | null;
	reads = 0;
	/** What a read of the keys does. False means the server didn't respond. */
	onRead: () => boolean | void = () => true;
	isBroken = false;

	constructor(...keys: UserKey[]) {
		for (const k of keys) this.add(k);
		this.now = keys.at(-1) ?? null;
	}

	add(k: UserKey): void {
		this.have.set(k.id, k.key);
		this.records.add(k.id);
	}

	current = async () => this.now;
	get = async (id: string) => this.have.get(id) ?? null;
	known = async (id: string) => this.records.has(id);
	read = async () => {
		this.reads++;
		return this.onRead() !== false;
	};
	broken = async () => this.isBroken;
}

export interface HasKeys {
	have: Map<string, CryptoKey>;
}

/** An update as another device posts it. */
export async function sealUpdate(key: UserKey, note: string, update: Uint8Array): Promise<LogPost> {
	const what = { kind: 'update', note } as const;
	const blob = await encrypt(await noteKey(key.key, note), key.id, what, update as Bytes);
	return { blob: base64(blob), edit: true };
}

/** A snapshot as another device posts it. */
export async function sealSnapshot(
	key: UserKey,
	note: string,
	through: number,
	doc: Y.Doc,
	head: Partial<Head> = {}
): Promise<LogPost> {
	const whole = { title: note, titled: true, tags: [], body: bodyOf(doc), images: {}, ...head };
	const state = Y.encodeStateAsUpdate(doc) as Bytes;
	const sealedHead = await encrypt(
		await headKey(key.key),
		key.id,
		{ kind: 'head', note, through },
		text(JSON.stringify(whole))
	);
	const sealedState = await encrypt(
		await noteKey(key.key, note),
		key.id,
		{ kind: 'state', note, through },
		state
	);
	return { through, head: base64(sealedHead), blob: base64(sealedState) };
}

export const bodyOf = (doc: Y.Doc): string => doc.getText('content').toString();

/** The doc that the server's log gives a device with `keys`. */
export async function logDoc(log: FakeLog, keys: HasKeys, note: string): Promise<Y.Doc> {
	const doc = new Y.Doc();
	for (const entry of log.row(note).entries) {
		const blob = unbase64(entry.blob);
		const key = blob && keys.have.get(keyIdOf(blob) ?? '');
		if (!blob || !key) continue;
		const what =
			entry.through === null
				? ({ kind: 'update', note } as const)
				: ({ kind: 'state', note, through: entry.through } as const);
		const plain = await decrypt(await noteKey(key, note), what, blob);
		if (plain) Y.applyUpdate(doc, plain);
	}
	return doc;
}

/** The head of the note's row, as a device with `keys` reads it. */
export async function logHead(log: FakeLog, keys: HasKeys, note: string): Promise<Head | null> {
	const row = log.row(note);
	const blob = row.head === null ? null : unbase64(row.head);
	const key = blob && keys.have.get(keyIdOf(blob) ?? '');
	if (!blob || !key || row.headSeq === null) return null;
	const what = { kind: 'head', note, through: row.headSeq - 1 } as const;
	const plain = await decrypt(await headKey(key), what, blob);
	return plain && (JSON.parse(new TextDecoder().decode(plain)) as Head);
}

export interface Tab {
	doc: Y.Doc;
	content: Y.Text;
	idb: IndexeddbPersistence;
	transport: LogTransport;
	stops: Stop[];
	notices: LogNotice[];
	/** Calls of the `synced` hook. */
	synced: number;
	/** Calls of the `marked` hook. */
	marks: number;
	/** Ends the page: nothing more is sent, and IndexedDB keeps the doc. */
	close(): Promise<void>;
}

export interface TabStart {
	id: string;
	/** The name of the IndexedDB database. Two tabs of one device share it. */
	db: string;
	log: LogApi;
	keys: LogKeys;
	minted?: () => boolean;
	seq?: number | null;
	head?: (doc: Y.Doc) => Head;
	keep?: () => () => void;
}

/** A doc on the log transport, wired as docs.svelte.ts wires an entry. */
export function tab(start: TabStart): Tab {
	const doc = new Y.Doc();
	const content = doc.getText('content');
	const idb = new IndexeddbPersistence(start.db, doc);
	const head =
		start.head ??
		((d: Y.Doc): Head => ({
			title: start.id,
			titled: true,
			tags: [],
			body: bodyOf(d),
			images: {}
		}));
	const t: Tab = {
		doc,
		content,
		idb,
		stops: [],
		notices: [],
		synced: 0,
		marks: 0,
		transport: null as unknown as LogTransport,
		async close() {
			t.transport.destroy();
			await idb.destroy();
			doc.destroy();
		}
	};
	t.transport = new LogTransport({
		id: start.id,
		doc,
		idb,
		api: start.log,
		keys: start.keys,
		seq: start.seq ?? null,
		hooks: {
			minted: start.minted ?? (() => false),
			head: () => head(doc),
			synced: () => void t.synced++,
			status: () => {},
			marked: () => void t.marks++,
			stopped: (why) => void t.stops.push(why),
			notice: (what) => void t.notices.push(what),
			keep: start.keep ?? (() => () => {})
		}
	});
	doc.on('update', (update: Uint8Array, origin: unknown) => t.transport.made(update, origin));
	return t;
}
