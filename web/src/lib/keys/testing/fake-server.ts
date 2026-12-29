// FakeServer returns the real server's statuses for each route. Of the signatures,
// it only checks an anchor's.

import type {
	AddBody,
	AnchorBody,
	Answer,
	DeviceBody,
	FirstBody,
	ListBody,
	PlacedOut,
	RecordOut,
	Signed,
	VersionOut
} from '../api';
import {
	b64u,
	ecdsaKey,
	hex,
	LABEL,
	parseAdd,
	parseRecord,
	parseVersion,
	parts,
	recipientId,
	sha256,
	text,
	unb64u,
	verify,
	type KeyRecord,
	type Passkey,
	type Version
} from '../encode';
import { PLACE_LIMIT } from '../rules';
import type { Ask, AskSent } from '../state.svelte';

/** `by` is the session that sent the answer. */
type Asked = Ask & { by?: string };

interface Reply {
	status: number;
	body: unknown;
}

const ok = (body: unknown = {}): Reply => ({ status: 200, body });
const refuse = (status: number, more: object = {}): Reply => ({
	status,
	body: { error: 'refused', ...more }
});

const hashOf = async (s: string) => b64u(await sha256(text(s)));

/** `before`: the request never arrives. `after`: the server takes it and the response is lost. */
export type Down = 'no' | 'before' | 'after';

export class FakeServer {
	time = 1_800_000_000;
	session = 'session-a';
	offered = true;
	down: Down = 'no';
	/** The server takes the next request of this route, as `METHOD path`, and drops its response. */
	lose: string | null = null;
	passkeys: Passkey[] = [];
	versions: (VersionOut & { text: string; parsed: Version; hash: string })[] = [];
	records: (RecordOut & { text: string; parsed: KeyRecord; hash: string })[] = [];
	wraps: PlacedOut[] = [];
	links: PlacedOut[] = [];
	anchors = new Map<string, { bytes: string; output: string | null; listed: boolean }>();
	bound = new Map<string, string>();
	seen = new Map<string, number>();
	removals: Answer['removals'] = [];
	signedOut: string[] = [];
	asks: Asked[] = [];
	/** When each session made its asks. */
	asked = new Map<string, number[]>();
	log: string[] = [];
	/** Statuses for the next requests of a route, returned before anything is stored. */
	next = new Map<string, number[]>();
	/** The server takes the next request of this route, as `METHOD path`, and returns this
	    status in place of its own. */
	instead = new Map<string, number>();
	/** Runs after the server handled a request, as `METHOD path`, and before it responds. */
	after: ((request: string) => void | Promise<void>) | null = null;
	#nonce = 0;

	get newest(): Version | undefined {
		return this.versions.at(-1)?.parsed;
	}

	install(): () => void {
		const real = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
			if (!url.pathname.startsWith('/api/keys')) return real(input, init);
			const method = init?.method ?? 'GET';
			const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
			this.log.push(`${method} ${url.pathname}`);
			if (this.down === 'before') throw new TypeError('no network');
			let reply: Reply;
			try {
				reply = await this.#route(method, url, body);
			} finally {
				await this.after?.(`${method} ${url.pathname}`);
			}
			const instead = this.instead.get(`${method} ${url.pathname}`);
			if (instead !== undefined) {
				this.instead.delete(`${method} ${url.pathname}`);
				reply = refuse(instead);
			}
			const lost = this.lose === `${method} ${url.pathname}`;
			if (lost) this.lose = null;
			if (this.down === 'after' || lost) throw new TypeError('no network');
			return new Response(JSON.stringify(reply.body), { status: reply.status });
		};
		return () => (globalThis.fetch = real);
	}

	async #route(method: string, url: URL, body: unknown): Promise<Reply> {
		const path = url.pathname.slice('/api/keys'.length);
		if (!this.offered) return { status: 404, body: { error: 'encryption is not offered' } };
		const forced = this.next.get(`${method} ${path}`)?.shift();
		if (forced === 0) throw new TypeError('no network');
		if (forced !== undefined) return refuse(forced);
		const [, kind, a, b] = path.split('/');
		if (kind === 'asks') return this.#ask(method, a, b, body);
		if (method === 'GET') return ok(await this.#read(url));
		if (path === '') return this.#first(body as FirstBody);
		if (path === '/list') return this.#list(body as ListBody);
		if (path === '/user') return this.#user(body as Signed);
		if (path === '/session') return this.#bind(body as DeviceBody);
		if (path === '/signout') return this.#signOut(body as DeviceBody);
		if (kind === 'anchors' && a) return this.#anchor(a, body as AnchorBody);
		if ((kind === 'wraps' || kind === 'links') && a && b)
			return this.#add(kind, a, b, body as AddBody);
		return refuse(404);
	}

	#nonceOk(nonce: string): boolean {
		const at = Number(nonce.split('@')[1]);
		return nonce.startsWith('good@') && this.time - at <= 300;
	}

	async #read(url: URL): Promise<Answer> {
		const after = Number(url.searchParams.get('after') ?? 0);
		const keysAfter = Number(url.searchParams.get('keys_after') ?? 0);
		const device = this.bound.get(this.session) ?? null;
		if (device) this.seen.set(device, this.time);
		const newest = this.newest;
		const lastRecord = this.records.at(-1);
		const opens = (to: string) =>
			to === device || newest?.recipients.some((r) => r.id === to && r.kind !== 'device');
		const inRecords = this.records.flatMap((r) =>
			r.parsed.wraps.map(([to, bytes]) => ({ key: r.parsed.key_id, to, by: r.parsed.by, bytes }))
		);
		const all = [...inRecords, ...this.wraps];
		return {
			time: this.time,
			nonces: Array.from({ length: 8 }, () => `good@${this.time}@${this.#nonce++}`),
			head:
				this.versions.length === 0
					? null
					: {
							version: this.versions.length,
							version_hash: this.versions.at(-1)?.hash ?? '',
							n: this.records.length,
							record_hash: lastRecord?.hash ?? ''
						},
			versions: this.versions
				.filter((v) => v.version > after)
				.map(({ version, bytes, sig, approval, proof }) => ({
					version,
					bytes,
					sig,
					approval,
					proof
				})),
			records: this.records
				.filter((r) => r.n > keysAfter)
				.map(({ n, bytes, sig }) => ({ n, bytes, sig })),
			anchors: [...this.anchors]
				.filter(([id, a]) => a.listed && newest?.recipients.some((r) => r.id === id))
				.map(([recipient, a]) => ({ recipient, bytes: a.bytes, output: a.output })),
			wraps: all.filter((w) => opens(w.to)),
			newest: await Promise.all(
				all
					.filter((w) => w.key === lastRecord?.parsed.key_id)
					.map(async (w) => ({
						to: w.to,
						sha256: b64u(await sha256(unb64u(w.bytes) ?? new Uint8Array(0)))
					}))
			),
			links: this.links,
			passkeys: this.passkeys,
			removals: this.removals.filter((r) => newest?.recipients.some((x) => x.id === r.recipient)),
			devices: (newest?.recipients ?? [])
				.filter((r) => r.kind === 'device')
				.map((r) => ({
					recipient: r.id,
					seen: this.seen.get(r.id) ?? null,
					sessions: [...this.bound].filter(([, d]) => d === r.id).map(([s]) => s)
				})),
			device
		};
	}

	async #takeVersion(body: FirstBody | ListBody): Promise<Reply | null> {
		const parsed = parseVersion(text(body.version));
		if (!parsed || !this.#nonceOk(parsed.nonce)) return refuse(422);
		if (parsed.version !== this.versions.length + 1) return refuse(409);
		const hash = await hashOf(body.version);
		if (parsed.prev !== (this.versions.at(-1)?.hash ?? null)) return refuse(422);
		for (const a of body.anchors) if (!this.anchors.has(a.recipient)) return refuse(409);
		this.versions.push({
			version: parsed.version,
			bytes: b64u(text(body.version)),
			sig: body.sig,
			approval: body.approval,
			proof: 'proof' in body ? body.proof : null,
			hash,
			text: body.version,
			parsed
		});
		for (const a of body.anchors) {
			const stored = this.anchors.get(a.recipient);
			if (stored) stored.listed = true;
		}
		for (const [session, device] of this.bound) {
			if (!parsed.recipients.some((r) => r.id === device)) this.bound.delete(session);
		}
		return null;
	}

	async #takeRecord(given: Signed): Promise<Reply | null> {
		const parsed = parseRecord(text(given.bytes));
		if (!parsed || !this.#nonceOk(parsed.nonce)) return refuse(422);
		if (parsed.n !== this.records.length + 1) return refuse(409);
		const hash = await hashOf(given.bytes);
		this.records.push({
			n: parsed.n,
			bytes: b64u(text(given.bytes)),
			sig: given.sig,
			hash,
			text: given.bytes,
			parsed
		});
		return null;
	}

	async #first(body: FirstBody): Promise<Reply> {
		if (this.versions.length > 0) return refuse(409);
		return (await this.#takeVersion(body)) ?? (await this.#takeRecord(body.record)) ?? ok();
	}

	async #list(body: ListBody): Promise<Reply> {
		if (this.versions.length === 0) return refuse(409);
		const before = this.newest;
		const next = parseVersion(text(body.version));
		const removes = before?.recipients.some((r) => !next?.recipients.some((x) => x.id === r.id));
		if (removes !== (body.record !== null)) return refuse(422);
		const adds = this.#adds(body, before, next);
		if (adds) return adds;
		const refused = await this.#takeVersion(body);
		if (refused) return refused;
		const by = next?.by ?? '';
		for (const w of body.wraps) this.wraps.push({ ...w, by });
		return (body.record && (await this.#takeRecord(body.record))) ?? ok();
	}

	#adds(body: ListBody, before?: Version, next?: Version | null): Reply | null {
		if (!before || !next) return null;
		const account = (p: Passkey) =>
			this.passkeys.some((q) => q.id === p.id && q.alg === p.alg && q.key === p.key);
		const passkeys = next.passkeys.filter((p) => !before.passkeys.some((q) => q.id === p.id));
		if (!passkeys.every(account)) return refuse(422);
		const added = next.recipients.filter((r) => !before.recipients.some((x) => x.id === r.id));
		if (added.length + passkeys.length > 0 && body.approval === null) return refuse(422);
		// A record has the wraps of its version.
		const byDevice = before.recipients.find((r) => r.id === next.by)?.kind === 'device';
		if (!byDevice || body.record !== null) return null;
		const newest = this.records.at(-1)?.parsed.key_id;
		const fits = (w: ListBody['wraps'][number]) =>
			w.key === newest && added.some((r) => r.id === w.to);
		if (!body.wraps.every(fits)) return refuse(422);
		return added.every((r) => body.wraps.some((w) => w.to === r.id)) ? null : refuse(409);
	}

	async #user(body: Signed): Promise<Reply> {
		const parsed = parseRecord(text(body.bytes));
		if (parsed && parsed.list !== this.versions.length) return refuse(409);
		return (await this.#takeRecord(body)) ?? ok();
	}

	#bind(body: DeviceBody): Reply {
		if (!this.newest?.recipients.some((r) => r.id === body.recipient && r.kind === 'device')) {
			return refuse(403);
		}
		if (!this.#nonceOk(body.nonce)) return refuse(422);
		this.bound.set(this.session, body.recipient);
		return ok();
	}

	#signOut(body: DeviceBody): Reply {
		this.signedOut.push(body.recipient);
		this.removals.push({ recipient: body.recipient, why: 'signout' });
		this.bound.delete(this.session);
		return ok();
	}

	async #anchor(recipient: string, body: AnchorBody): Promise<Reply> {
		const [bytes, x25519, ecdsa] = [body.bytes, body.x25519, body.ecdsa].map(unb64u);
		const sig = unb64u(body.sig);
		if (!bytes || !x25519 || !ecdsa || !sig) return refuse(422);
		if (body.output !== null && !/^[0-9a-f]{16}$/.test(body.output)) return refuse(422);
		if ((await recipientId(x25519, ecdsa)) !== recipient) return refuse(422);
		const signed = parts(text(body.nonce), text(body.output ?? ''), await sha256(bytes));
		if (!(await verify(await ecdsaKey(ecdsa), LABEL.anchor, signed, sig))) return refuse(403);
		const listed = this.newest?.recipients.find((r) => r.id === recipient);
		const wrongKind =
			listed?.kind === 'device' ||
			(listed && (listed.kind === 'passkey') !== (body.output !== null));
		if (wrongKind) return refuse(422);
		const has = this.anchors.get(recipient);
		if (has && has.bytes !== body.bytes) return refuse(409);
		if (has && (has.listed || !listed)) return ok();
		if (!this.#nonceOk(body.nonce)) return refuse(422);
		const stored = { bytes: body.bytes, output: body.output, listed: listed !== undefined };
		this.anchors.set(recipient, stored);
		return ok();
	}

	#add(kind: 'wraps' | 'links', key: string, to: string, body: AddBody): Reply {
		const add = parseAdd(text(body.signed));
		const place = kind === 'wraps' ? this.wraps : this.links;
		if (add?.key !== key || add.to !== to) return refuse(422);
		const here = place.filter((p) => p.key === key && p.to === to);
		if (here.some((p) => p.bytes === add.bytes)) return ok();
		if (here.filter((p) => p.by === add.by).length >= PLACE_LIMIT)
			return refuse(409, { full: true });
		if (!this.#nonceOk(add.nonce)) return refuse(422);
		place.push({ key, to, by: add.by, bytes: add.bytes });
		return ok();
	}

	/** The asks as a `GET` gives them. */
	get shown(): Ask[] {
		return this.asks.map((asked) => {
			const ask = { ...asked };
			delete ask.by;
			return ask;
		});
	}

	#ask(method: string, id: string | undefined, step: string | undefined, body: unknown): Reply {
		this.asks = this.asks.filter((a) => this.time - a.made < 600);
		const { asks, session } = this;
		if (id === undefined && method === 'GET') return ok({ asks: this.shown });
		if (id === undefined) {
			const made = (this.asked.get(session) ?? []).filter((at) => this.time - at < 86_400);
			if (made.length >= 5) return refuse(429, { limit: 'day' });
			const others = asks.filter((a) => a.session !== session);
			if (others.length >= 8) return refuse(429, { limit: 'asks' });
			this.asked.set(session, [...made, this.time]);
			const ask = {
				...(body as AskSent),
				id: hex(crypto.getRandomValues(new Uint8Array(16))),
				session,
				made: this.time,
				failed: 0
			};
			this.asks = [...others, ask];
			return ok({ id: ask.id });
		}
		const ask = asks.find((a) => a.id === id);
		if (!ask) return refuse(404);
		const asked = ask.session === session;
		const answered = ask.by === session;
		const bound = this.bound.has(session);
		const end = () => (this.asks = this.asks.filter((a) => a !== ask));
		if (method === 'DELETE') {
			if (!asked && !(answered && bound)) return refuse(403);
			end();
			return ok();
		}
		const { bytes } = body as { bytes?: string };
		if (!['answer', 'confirm', 'failed', 'sealed'].includes(step ?? '')) return refuse(404);
		if ((step === 'failed') !== (bytes === undefined)) return refuse(422);
		if (step === 'answer' ? asked || !bound : step === 'sealed' ? !answered : !asked)
			return refuse(403);
		if ((step === 'answer') === (ask.answer !== undefined)) return refuse(409);
		if (step === 'answer') Object.assign(ask, { answer: bytes, by: session });
		else if (step === 'confirm') ask.confirm = bytes;
		else if (step === 'sealed') ask.sealed = bytes;
		else {
			for (const gone of ['answer', 'confirm', 'sealed', 'by'] as const) delete ask[gone];
			if (++ask.failed >= 3) end();
		}
		return ok();
	}
}
