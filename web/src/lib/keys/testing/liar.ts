import { hkdfKey, keyCheck, keyId, link as makeLink, wrap as makeWrap } from '../aead';
import type { AddBody, Answer, ListBody, Signed } from '../api';
import type { DeviceRecord } from '../device';
import {
	b64u,
	encodeRecord,
	encodeVersion,
	hex,
	LABEL,
	parseAdd,
	parseRecord,
	parseVersion,
	sha256,
	sign,
	text,
	unb64u,
	type Bytes,
	type KeyRecord,
	type Recipient,
	type Version
} from '../encode';
import type { FakeServer } from './fake-server';

export type Stored = FakeServer['versions'][number];
export type StoredRecord = FakeServer['records'][number];

/** A link gives the older key `to` to a holder of `key`. `at` is the count of requests
    before the one that gave it. */
export interface Given {
	kind: 'wrap' | 'link';
	key: string;
	to: string;
	session: string;
	at: number;
}

export type Lie = 'older' | 'omit' | 'repeat' | 'reorder' | 'unstored' | 'nonces';

export interface Made {
	id: string;
	bytes: Bytes;
	check: string;
}

const decoder = new TextDecoder();

function need(value: string): Bytes {
	const bytes = unb64u(value);
	if (!bytes) throw new Error('not base64url');
	return bytes;
}

export class Liar {
	given: Given[] = [];
	requests = 0;
	versions = new Map<string, Version>();
	lies: Lie[] = [];
	#held: {
		request: string;
		session: string | null;
		left: number;
		early: boolean;
		reached: boolean;
		until: Promise<void>;
	} | null = null;

	constructor(
		readonly server: FakeServer,
		readonly user: string,
		readonly random: () => number
	) {}

	/** `before` runs at each request to the keys, before what the request gives counts. */
	install(before: () => void): () => void {
		const answers = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
			if (!url.pathname.startsWith('/api/keys')) return answers(input, init);
			before();
			// A request counts from when it's sent; a check of the device can come during its awaits.
			const at = this.requests++;
			const { session } = this.server;
			const method = init?.method ?? 'GET';
			const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
			await this.#log(method, url.pathname.slice('/api/keys'.length), body, { at, session });
			const held = this.#held;
			const matches =
				held !== null &&
				`${method} ${url.pathname}`.startsWith(held.request) &&
				(held.session === null || held.session === session);
			const now = held && matches && --held.left === 0 ? held : null;
			if (now) {
				this.#held = null;
				now.reached = true;
			}
			if (now?.early) await now.until;
			const res = await answers(input, init);
			if (now && !now.early) await now.until;
			if (method !== 'GET' || url.pathname !== '/api/keys' || !res.ok) return res;
			const shown = await this.#shown((await res.json()) as Answer, url);
			return new Response(JSON.stringify(shown), { status: 200 });
		};
		return () => (globalThis.fetch = answers);
	}

	/** The server takes the `nth` request from now that starts with `request`, of `session`
	    when one is given, and its response waits for `release`. With `early`, the server
	    only takes the request at `release`. */
	hold(
		request: string,
		nth = 1,
		session: string | null = null,
		early = false
	): { reached: () => boolean; release: () => void } {
		let release = () => {};
		const until = new Promise<void>((r) => (release = r));
		const held = { request, session, left: nth, early, reached: false, until };
		this.#held = held;
		return {
			reached: () => held.reached,
			release: () => {
				if (this.#held === held) this.#held = null;
				release();
			}
		};
	}

	/** The keys that a holder of the recipient ids `ids` opens. */
	opens(
		ids: readonly string[],
		had: Iterable<string>,
		skip: (g: Given) => boolean = () => false
	): Set<string> {
		const known = new Set(had);
		const given = this.given.filter((g) => !skip(g));
		for (let grew = true; grew;) {
			grew = false;
			for (const g of given) {
				const opened = g.kind === 'wrap' ? ids.includes(g.to) : known.has(g.key);
				const key = g.kind === 'wrap' ? g.key : g.to;
				if (opened && !known.has(key)) grew = Boolean(known.add(key));
			}
		}
		return known;
	}

	#give(
		kind: Given['kind'],
		key: string,
		to: string,
		by = { at: this.requests, session: this.server.session }
	): void {
		this.given.push({ kind, key, to, ...by });
	}

	#gives(signed: Signed | null | undefined, by?: { at: number; session: string }): void {
		const record = signed && parseRecord(text(signed.bytes));
		if (!record) return;
		for (const [to] of record.wraps) this.#give('wrap', record.key_id, to, by);
		if (record.from !== null && record.link !== null) {
			this.#give('link', record.key_id, record.from, by);
		}
	}

	async #log(
		method: string,
		path: string,
		body: unknown,
		by: { at: number; session: string }
	): Promise<void> {
		const [, kind] = path.split('/');
		if (method === 'POST' && (path === '' || path === '/list')) {
			const sent = body as ListBody;
			for (const w of sent.wraps ?? []) this.#give('wrap', w.key, w.to, by);
			this.#gives(sent.record, by);
			const version = parseVersion(text(sent.version));
			if (version) this.versions.set(b64u(await sha256(text(sent.version))), version);
		}
		if (method === 'POST' && path === '/user') this.#gives(body as Signed, by);
		if (method === 'PUT' && (kind === 'wraps' || kind === 'links')) {
			const add = parseAdd(text((body as AddBody).signed));
			if (add) this.#give(kind === 'wraps' ? 'wrap' : 'link', add.key, add.to, by);
		}
	}

	async #shown(answer: Answer, url: URL): Promise<Answer> {
		for (const v of this.server.versions) this.versions.set(v.hash, v.parsed);
		const lie = this.lies.shift();
		if (lie === undefined) return answer;
		if (lie === 'unstored') return { ...answer, newest: [] };
		if (lie === 'nonces') return { ...answer, nonces: [] };
		let { versions, records } = this.server;
		if (lie === 'older' && versions.length > 1) {
			versions = versions.slice(0, -1);
			records = recordsOf(versions, records);
		}
		if (lie === 'omit' && records.length > 1) {
			const left = 1 + Math.floor(this.random() * (records.length - 1));
			records = records.filter((_, i) => i !== left);
		}
		if (lie === 'repeat' && records.length > 0 && versions.length > 0) {
			records = [...records, await this.#again(records, versions.at(-1)!)];
		}
		const after = Number(url.searchParams.get('after') ?? 0);
		const keysAfter = Number(url.searchParams.get('keys_after') ?? 0);
		const top = versions.at(-1);
		const end = records.at(-1);
		const shown: Answer = {
			...answer,
			head: top
				? {
						version: top.version,
						version_hash: top.hash,
						n: end?.n ?? 0,
						record_hash: end?.hash ?? ''
					}
				: null,
			versions: versions
				.filter((v) => v.version > after)
				.map(({ version, bytes, sig, approval, proof }) => ({
					version,
					bytes,
					sig,
					approval,
					proof
				})),
			records: records
				.filter((r) => r.n > keysAfter)
				.map(({ n, bytes, sig }) => ({ n, bytes, sig })),
			newest: end?.parsed.key_id === this.server.records.at(-1)?.parsed.key_id ? answer.newest : []
		};
		if (lie === 'reorder') {
			shown.versions = this.#shuffled(shown.versions);
			shown.records = this.#shuffled(shown.records);
		}
		return shown;
	}

	/** The record doesn't require a signature that verifies. */
	async #again(records: readonly StoredRecord[], top: Stored): Promise<StoredRecord> {
		const end = records.at(-1)!;
		const old = records[Math.floor(this.random() * records.length)]!;
		const other = crypto.getRandomValues(new Uint8Array(32));
		const same =
			this.random() < 0.5 ? { check: b64u(other) } : { key_id: hex(other.subarray(0, 8)) };
		const parsed: KeyRecord = {
			...old.parsed,
			...same,
			n: end.n + 1,
			prev: end.hash,
			from: end.parsed.key_id,
			link: b64u(new Uint8Array(48)),
			list: top.version,
			list_hash: top.hash,
			why: 'age',
			wraps: []
		};
		return stored(parsed, old.sig);
	}

	#shuffled<T>(items: readonly T[]): T[] {
		const out = [...items];
		for (let i = out.length - 1; i > 0; i--) {
			const j = Math.floor(this.random() * (i + 1));
			[out[i], out[j]] = [out[j]!, out[i]!];
		}
		return out;
	}

	async version(b: DeviceRecord, base: Stored, recipients: Recipient[]): Promise<Stored> {
		const parsed: Version = {
			...base.parsed,
			version: base.version + 1,
			prev: base.hash,
			nonce: `${b.id}@${base.version + 1}`,
			by: b.id,
			recipients
		};
		const bytes = encodeVersion(parsed);
		const hash = b64u(await sha256(bytes));
		this.versions.set(hash, parsed);
		return {
			version: parsed.version,
			bytes: b64u(bytes),
			sig: b64u(await sign(b.ecdsa, LABEL.list, bytes)),
			approval: null,
			proof: null,
			hash,
			text: decoder.decode(bytes),
			parsed
		};
	}

	fork(fork: Stored): void {
		this.server.versions = [...this.server.versions.slice(0, fork.version - 1), fork];
		this.server.records = recordsOf(this.server.versions, this.server.records);
	}

	async record(
		b: DeviceRecord,
		list: Stored,
		from: Made,
		to: readonly string[],
		session: string
	): Promise<Made> {
		const bytes = crypto.getRandomValues(new Uint8Array(32));
		const key = await hkdfKey(bytes);
		const id = await keyId(key);
		const check = b64u(await keyCheck(key, need(list.hash)));
		const wraps: [string, string][] = [];
		for (const r of list.parsed.recipients.filter((x) => to.includes(x.id))) {
			const x25519 = need(r.x25519);
			wraps.push([r.id, b64u(await makeWrap(bytes, this.user, { id: r.id, x25519 }))]);
		}
		const end = this.server.records.at(-1);
		const parsed: KeyRecord = {
			user: this.user,
			n: (end?.n ?? 0) + 1,
			key_id: id,
			check,
			from: from.id,
			list: list.version,
			list_hash: list.hash,
			prev: end?.hash ?? null,
			nonce: `${b.id}@record`,
			time: this.server.time,
			why: 'age',
			by: b.id,
			link: b64u(await makeLink(key, from.bytes, need(from.check))),
			wraps
		};
		const record = await stored(
			parsed,
			b64u(await sign(b.ecdsa, LABEL.record, encodeRecord(parsed)))
		);
		this.server.records.push(record);
		this.#gives({ bytes: record.text, sig: record.sig }, { at: this.requests, session });
		return { id, bytes, check };
	}

	async wrap(b: DeviceRecord, made: Made, to: Recipient, session: string): Promise<void> {
		const x25519 = need(to.x25519);
		const bytes = b64u(await makeWrap(made.bytes, this.user, { id: to.id, x25519 }));
		this.server.wraps.push({ key: made.id, to: to.id, by: b.id, bytes });
		this.#give('wrap', made.id, to.id, { at: this.requests, session });
	}
}

function recordsOf(versions: readonly Stored[], records: readonly StoredRecord[]): StoredRecord[] {
	const hashes = new Set(versions.map((v) => v.hash));
	const cut = records.findIndex((r) => !hashes.has(r.parsed.list_hash));
	return cut < 0 ? [...records] : records.slice(0, cut);
}

async function stored(parsed: KeyRecord, sig: string): Promise<StoredRecord> {
	const bytes = encodeRecord(parsed);
	return {
		n: parsed.n,
		bytes: b64u(bytes),
		sig,
		text: decoder.decode(bytes),
		parsed,
		hash: b64u(await sha256(bytes))
	};
}
