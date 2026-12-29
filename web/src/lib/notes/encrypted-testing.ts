import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { base64 } from '$lib/api/base64';
import { ApiError, type LogPost, type WireNote } from '$lib/api/client';
import {
	b64u,
	encodeEndProof,
	encodeEndSigned,
	hex,
	LABEL,
	parts,
	sign,
	text,
	type Recipient
} from '$lib/keys/encode';

import { FakeLog, sealSnapshot, sealUpdate, userKey } from './log-testing';
import { newNoteId } from './minted';
import type { Head, UserKey } from './log-transport';
import type { Ended } from './types';

export const USER = 'u-ada';
const STAMP = '2026-11-01T00:00:00.000Z';

export interface Signer {
	recipient: Recipient;
	key: CryptoKey;
}

/** The recipient id is 32 hex digits, as a real one is. */
export async function signer(kind: Recipient['kind'] = 'device'): Promise<Signer> {
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
		'sign',
		'verify'
	]);
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
	const id = hex(crypto.getRandomValues(new Uint8Array(16)));
	const recipient = { id, kind, x25519: '', ecdsa: b64u(raw), label: null, passkey: null };
	return { recipient, key: pair.privateKey };
}

/** The proof that `by` ended the encryption of `note` at `through`. */
export async function endProof(by: Signer, note: string, through: number): Promise<Ended> {
	const nonce = 'nonce-from-the-server';
	const signed = encodeEndSigned({ user: USER, note, through, by: by.recipient.id });
	const sig = await sign(by.key, LABEL.end, parts(text(nonce), signed));
	const bytes = encodeEndProof({ by: by.recipient.id, sig: b64u(sig) });
	return { through, nonce, proof: base64(bytes) };
}

/** What rows.ts and the log transport read of a device's keys. */
export class FakeChain {
	user = USER;
	setUp = true;
	on = false;
	reached = true;
	broken = false;
	reads = 0;
	have = new Map<string, CryptoKey>();
	records = new Set<string>();
	versions: { version: { recipients: Recipient[] } }[] = [];
	/** The key that the device encrypts with, and null while it can't send. */
	now: UserKey | null = null;
	onRead: () => void = () => {};

	get newest() {
		return this.versions.at(-1);
	}

	add(k: UserKey): void {
		this.have.set(k.id, k.key);
		this.records.add(k.id);
		this.now = k;
	}

	list(...signers: Signer[]): void {
		this.versions.push({ version: { recipients: signers.map((s) => s.recipient) } });
	}

	keyFor(id: string): CryptoKey | null {
		return this.have.get(id) ?? null;
	}

	recordOf(id: string): object | undefined {
		return this.records.has(id) ? {} : undefined;
	}

	currentKey(): UserKey | null {
		return this.now;
	}

	async read(): Promise<void> {
		this.reads++;
		this.onRead();
	}
}

export interface Asked {
	method: string;
	path: string;
	body: unknown;
}

const json = (status: number, body: unknown): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' }
	});

/** Parses a query value as Rust's `i64` does; null where Rust's parse fails. */
function i64(text: string | null): number | null {
	if (text === null || !/^[+-]?\d+$/.test(text)) return null;
	const n = BigInt(text);
	return n >= -(2n ** 63n) && n < 2n ** 63n ? Number(n) : null;
}

export class FakeNotes {
	readonly log = new FakeLog((id) => this.plain.has(id));
	readonly plain = new Map<string, WireNote>();
	readonly asked: Asked[] = [];
	cursor = 1;
	/** Ids whose rows changed since the last listing. */
	#moved = new Set<string>();
	#tombstones = new Set<string>();
	/** A row that the server sends instead of the one it stores. */
	readonly lies = new Map<string, Record<string, unknown>>();
	offline = false;
	/** Whether the REST create makes a plaintext note. Off, it returns 404. */
	creates = false;
	neighbors: Record<string, unknown> = { me: USER, stubs: [], people: [] };

	/** Replaces `fetch`. Call the returned function to restore it. */
	install(): () => void {
		const was = globalThis.fetch;
		globalThis.fetch = (input, init) => this.#answer(input, init);
		return () => void (globalThis.fetch = was);
	}

	asks(method: string, path: RegExp): Asked[] {
		return this.asked.filter((a) => a.method === method && path.test(a.path));
	}

	touch(id: string): void {
		this.cursor++;
		this.#moved.add(id);
	}

	put(row: WireNote): void {
		this.#gone.delete(row.id);
		this.plain.set(row.id, row);
		this.touch(row.id);
	}

	/** Ids deleted with content; a GET of the note returns 410. */
	readonly #gone = new Set<string>();

	delete(id: string, empty = false): void {
		if (empty) this.#gone.delete(id);
		else this.#gone.add(id);
		this.plain.delete(id);
		this.log.rows.delete(id);
		this.log.tombstones.add(id);
		this.#tombstones.add(id);
		this.cursor++;
	}

	/** A note's row as a listing returns it. */
	row(id: string): Record<string, unknown> | null {
		const lie = this.lies.get(id);
		if (lie) return lie;
		const kept = this.plain.get(id);
		if (kept) return kept;
		const log = this.log.rows.get(id);
		if (!log) return null;
		return {
			id,
			owner: USER,
			title: '',
			titled: false,
			body: '',
			tags: [],
			created_at: STAMP,
			updated_at: STAMP,
			updated_by: USER,
			private: true,
			shared: false,
			encrypted: true,
			seq: log.last,
			head: log.head ?? undefined,
			head_seq: log.headSeq ?? undefined
		};
	}

	#ids(): string[] {
		return [...new Set([...this.plain.keys(), ...this.log.rows.keys(), ...this.lies.keys()])];
	}

	async #answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
		const method = init?.method ?? 'GET';
		const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
		this.asked.push({ method, path: url.pathname + url.search, body });
		if (this.offline) throw new TypeError('Failed to fetch');
		try {
			return await this.#route(method, url, body);
		} catch (err) {
			if (!(err instanceof ApiError)) throw err;
			return json(err.status, { error: err.message, ...err.said });
		}
	}

	async #route(method: string, url: URL, body: unknown): Promise<Response> {
		const path = url.pathname;
		const note = /^\/api\/notes\/([^/]+)(\/[a-z]+)?$/.exec(path);
		const id = note ? decodeURIComponent(note[1]!) : '';
		if (path === '/api/notes' && method === 'GET') return this.#listing(url);
		if (path === '/api/notes' && method === 'POST' && this.creates) {
			const { title, private: priv } = body as { title: string; private?: boolean };
			const row = plainRow(newNoteId(), { title, private: priv === true });
			this.put(row);
			return json(201, row);
		}
		if (path === '/api/notes/discover') return this.#discover(body as { title: string });
		if (path === '/api/titles') return json(200, { titles: [], people: [] });
		if (path === '/api/neighbors') return json(200, this.neighbors);
		if (path === '/api/people') return json(200, { people: [] });
		if (path === '/api/auth/me') return new Response(null, { status: 204 });
		const encrypted = this.log.rows.get(id)?.encrypted === true;
		if (note?.[2] === '/encrypted' && method === 'GET') {
			const after = i64(url.searchParams.get('after'));
			if (after === null) return json(422, { error: 'after is not a number' });
			return json(200, await this.log.pull(id, after, url.searchParams.get('tag')));
		}
		if (note?.[2] === '/encrypted' && method !== 'POST') return new Response(null, { status: 405 });
		if (note?.[2] === '/encrypted') {
			const stored = await this.log.post(id, body as LogPost);
			this.touch(id);
			return json(200, stored);
		}
		const plaintext =
			note?.[2] === '/state' ||
			note?.[2] === '/history' ||
			(note?.[2] === '/readers' && method === 'PUT');
		if (plaintext && encrypted) return json(423, { error: 'the note is encrypted' });
		if (note?.[2] === '/readers' && method === 'PUT') return this.#readers(id, body);
		if (note && !note[2] && method === 'GET') {
			const row = this.row(id);
			if (row) return json(200, row);
			if (this.#gone.has(id)) return json(410, { error: 'the note was deleted' });
			return json(404, { error: 'not found' });
		}
		if (note && !note[2] && method === 'PUT') return this.#update(id, body as Partial<WireNote>);
		if (note && !note[2] && method === 'DELETE') return this.#delete(id, url);
		return json(404, { error: 'not found' });
	}

	#listing(url: URL): Response {
		const since = url.searchParams.get('since');
		if (since === null) {
			this.#moved.clear();
			this.#tombstones.clear();
			const notes = this.#ids().flatMap((id) => this.row(id) ?? []);
			return json(200, { notes, cursor: this.cursor });
		}
		const notes = [...this.#moved].flatMap((id) => this.row(id) ?? []);
		const tombstones = [...this.#tombstones];
		this.#moved.clear();
		this.#tombstones.clear();
		return json(200, { notes, tombstones, cursor: this.cursor });
	}

	#discover({ title }: { title: string }): Response {
		const found = [...this.plain.values()].find(
			(n) => n.private !== true && n.title.toLowerCase() === title.toLowerCase()
		);
		return found ? json(200, found) : json(404, { error: 'not found' });
	}

	#readers(id: string, body: unknown): Response {
		const row = this.plain.get(id);
		if (!row) return json(404, { error: 'not found' });
		const state = (body as { state: string }).state === 'public' ? 'public' : 'private';
		const next = { ...row, private: state === 'private', shared: false };
		this.put(next);
		return json(200, { note: next, state, people: [] });
	}

	#update(id: string, patch: Partial<WireNote>): Response {
		const lie = this.lies.get(id);
		if (lie) return json(200, { ...lie, ...patch });
		if (this.log.rows.get(id)?.encrypted) return json(423, { error: 'the note is encrypted' });
		const row = this.plain.get(id);
		if (!row) return json(404, { error: 'not found' });
		const next = { ...row, ...patch };
		this.put(next);
		return json(200, next);
	}

	#delete(id: string, url: URL): Response {
		const asked = url.searchParams.get('if_seq');
		const at = i64(asked);
		const empty = url.searchParams.get('if_empty');
		const parses = (asked === null || at !== null) && /^(true|false)$/.test(empty ?? 'false');
		if (!parses) return json(400, { error: 'the query does not parse' });
		if (at !== null && empty === 'true')
			return json(422, { error: 'if_seq does not combine with if_empty' });
		const log = this.log.rows.get(id);
		if (!log && !this.plain.has(id)) return json(404, { error: 'not found' });
		const encrypted = log?.encrypted === true;
		if (empty === 'true' && encrypted) return json(423, { error: 'the note is encrypted' });
		if (at !== null && !encrypted) return json(409, { error: 'the note is not encrypted' });
		if (at !== null && at !== log?.last)
			return json(409, { error: 'the note has another last seq', seq: log?.last });
		this.delete(id, empty === 'true');
		return new Response(null, { status: 204 });
	}

	/** An encrypted note made by another device, through the log's route. */
	async encrypted(
		id: string,
		key: UserKey,
		body: string,
		head: Partial<Head> = {}
	): Promise<Y.Doc> {
		const doc = new Y.Doc();
		doc.getText('content').insert(0, body);
		await this.encrypts(id, key, doc, head);
		return doc;
	}

	/** Another device encrypts the note, with the state of `doc` as its log. */
	async encrypts(id: string, key: UserKey, doc: Y.Doc, head: Partial<Head> = {}): Promise<void> {
		this.plain.delete(id);
		const post = await sealSnapshot(key, id, -1, doc, { title: id, ...head });
		this.log.postNow(id, { ...post, create: true });
		this.touch(id);
	}

	/** Another device types into its `doc` and posts the update. */
	async types(id: string, key: UserKey, doc: Y.Doc, typed: string): Promise<void> {
		const before = Y.encodeStateVector(doc);
		doc.getText('content').insert(doc.getText('content').length, typed);
		this.log.postNow(id, await sealUpdate(key, id, Y.encodeStateAsUpdate(doc, before)));
		this.touch(id);
	}

	/** Another device decrypts the note to share it, so the row is plaintext. */
	decrypted(id: string, body: string, over: Partial<WireNote> = {}): WireNote {
		const log = this.log.row(id);
		log.encrypted = false;
		const row: WireNote = {
			id,
			owner: USER,
			title: id,
			titled: true,
			body,
			tags: [],
			created_at: STAMP,
			updated_at: STAMP,
			private: true,
			shared: true,
			seq: log.last + 1,
			...over
		};
		this.put(row);
		return row;
	}
}

export const plainRow = (id: string, over: Partial<WireNote> = {}): WireNote => ({
	id,
	owner: USER,
	title: id,
	titled: true,
	body: '',
	tags: [],
	created_at: STAMP,
	updated_at: STAMP,
	seq: 0,
	...over
});

/** A device that is set up, with one user key that the server has as newest. */
export async function setUp(
	server: FakeNotes
): Promise<{ chain: FakeChain; key: UserKey; device: Signer }> {
	const chain = new FakeChain();
	const key = await userKey();
	chain.add(key);
	const device = await signer();
	chain.list(device);
	server.log.newest = key.id;
	return { chain, key, device };
}

const MESSAGE_SYNC = 0;
const MESSAGE_STORED = 66;

export class FakeSocket {
	static all: FakeSocket[] = [];

	static of(id: string): FakeSocket | undefined {
		return FakeSocket.all.findLast((s) => s.url.includes(`/sync/${id}?`));
	}

	readonly CONNECTING = 0;
	readonly OPEN = 1;
	readonly CLOSED = 3;
	readyState = 0;
	binaryType = 'arraybuffer';
	readonly sent: Uint8Array[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
	onclose: ((e: { code: number }) => void) | null = null;
	onerror: (() => void) | null = null;
	server: ((bytes: Uint8Array) => void) | null = null;

	constructor(readonly url: string) {
		FakeSocket.all.push(this);
	}

	get closed(): boolean {
		return this.readyState === this.CLOSED;
	}

	send(data: ArrayBuffer | Uint8Array): void {
		const bytes = new Uint8Array(data).slice();
		this.sent.push(bytes);
		this.server?.(bytes);
	}

	close(code = 1000): void {
		if (this.closed) return;
		this.readyState = this.CLOSED;
		this.onclose?.({ code });
	}

	open(): void {
		this.readyState = this.OPEN;
		this.onopen?.();
	}

	deliver(bytes: Uint8Array): void {
		this.onmessage?.({ data: bytes.slice().buffer });
	}

	/** Every sync frame that the client sent, as text, to look for a string. */
	text(): string {
		const decoder = new TextDecoder('latin1');
		return this.sent
			.filter((f) => f[0] === MESSAGE_SYNC)
			.map((f) => decoder.decode(f))
			.join('\n');
	}

	updates(): Uint8Array[] {
		return this.sent.filter((f) => f[0] === MESSAGE_SYNC && f[1] === syncProtocol.messageYjsUpdate);
	}
}

/**
 * Opens the socket and replies as a server whose doc is `doc`, echoing each
 * stored-token message. With `lies`, the server opens the handshake with an
 * empty state vector, so the client sends its whole doc.
 */
export function serve(socket: FakeSocket, doc: Y.Doc, lies = false): void {
	socket.server = (bytes) => {
		const decoder = decoding.createDecoder(bytes);
		const type = decoding.readVarUint(decoder);
		if (type === MESSAGE_STORED) return socket.deliver(bytes);
		if (type !== MESSAGE_SYNC) return;
		const encoder = encoding.createEncoder();
		encoding.writeVarUint(encoder, MESSAGE_SYNC);
		syncProtocol.readSyncMessage(decoder, encoder, doc, socket);
		if (encoding.length(encoder) > 1) socket.deliver(encoding.toUint8Array(encoder));
	};
	socket.open();
	const encoder = encoding.createEncoder();
	encoding.writeVarUint(encoder, MESSAGE_SYNC);
	if (lies) {
		encoding.writeVarUint(encoder, syncProtocol.messageYjsSyncStep1);
		encoding.writeVarUint8Array(encoder, Y.encodeStateVector(new Y.Doc()));
	} else syncProtocol.writeSyncStep1(encoder, doc);
	socket.deliver(encoding.toUint8Array(encoder));
}
