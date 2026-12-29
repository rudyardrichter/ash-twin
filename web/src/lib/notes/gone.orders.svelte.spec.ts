// The text that a device has for a note that the server deleted, or that this
// person can't edit. After an order of events settles:
//   1. No note on the server that isn't private has text of a note that was
//      private or deleted.
//   2. Each typed word is in a note or a draft that the person can open.
//   3. A deleted note isn't back.
//   4. Once everything is delivered, the device has no unsent mark.
//   5. The note's text is in one draft at most.
// The specs run in one module graph, so `reload` doesn't close the open docs.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { notice } from '$lib/app/notice.svelte';

import { acquireDoc, closeAll, discardDoc, spliceBody, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve } from './encrypted-testing';
import { forgetMinted, isMinted, markMinted, mintedIds, newNoteId } from './minted';
import { Saves, saves } from './saves';
import { notes } from './store.svelte';
import { adopt } from './undelivered';
import { forgetSaves, forgetUnsynced, storedSaves, unsentDocs, unsyncedIds } from './unsynced';

const flags = vi.hoisted(() => ({ moved: null as ((cursor: number) => void) | null }));

vi.mock('$lib/api/feed', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/api/feed')>()),
	follow: (moved: (cursor: number) => void) => {
		flags.moved = moved;
		return () => {};
	}
}));

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	const { FakeSocket } = await import('./encrypted-testing');
	class Faked extends m.WebsocketProvider {
		constructor(...args: ConstructorParameters<typeof m.WebsocketProvider>) {
			const [url, room, doc, opts] = args;
			const socket = FakeSocket as unknown as typeof WebSocket;
			super(url, room, doc, {
				...opts,
				disableBc: true,
				WebSocketPolyfill: socket,
				maxBackoffTime: 150
			});
		}
	}
	return { ...m, WebsocketProvider: Faked };
});

vi.hoisted(() =>
	localStorage.setItem('ashtwin:user', JSON.stringify({ id: 'u-ada', handle: 'ada' }))
);

const ADA = 'u-ada';
const BOB = 'u-bob';
const BASE = 'low tide';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The server: notes, who may edit them, and the sockets of this device. */
class World {
	readonly docs = new Map<string, Y.Doc>();
	readonly owner = new Map<string, string>();
	readonly priv = new Set<string>();
	/** Bob's notes that Ada may edit. */
	readonly shared = new Set<string>();
	readonly deleted = new Set<string>();
	readonly drafts = new Set<string>();
	readonly sockets: FakeSocket[] = [];
	readonly typed: string[] = [];
	readonly reached = new Set<string>();
	offline = false;

	constructor(
		readonly server: FakeNotes,
		readonly note: string
	) {}

	can(id: string): boolean {
		return this.docs.has(id) && (this.owner.get(id) === ADA || this.shared.has(id));
	}

	/** This run's note and its drafts. Sockets for other spec files' ids are closed. */
	mine(id: string): boolean {
		if (id === this.note || this.drafts.has(id)) return true;
		const named = [...Object.values(storedSaves()), ...saves.records().map((r) => r.save)];
		if (!named.some((s) => s.draft === id)) return false;
		this.drafts.add(id);
		return true;
	}

	make(id: string, owner: string, body: string): void {
		const doc = new Y.Doc();
		doc.getText('content').insert(0, body);
		this.docs.set(id, doc);
		this.owner.set(id, owner);
		if (owner === BOB) this.shared.add(id);
		this.sync(id);
	}

	sync(id: string): void {
		const doc = this.docs.get(id);
		if (!doc || !this.can(id)) return;
		const body = doc.getText('content').toString();
		if (id === this.note) for (const w of this.typed) if (body.includes(w)) this.reached.add(w);
		if (body === '' && !this.server.plain.has(id)) return;
		const given = doc.getMap('meta').get('title');
		const titled = typeof given === 'string' && given !== '';
		this.server.put(
			plainRow(id, {
				title: titled ? given : body.split('\n')[0] || 'untitled',
				titled,
				body,
				owner: this.owner.get(id),
				...(this.priv.has(id) && { private: true }),
				...(this.owner.get(id) === BOB && { shared: true })
			})
		);
	}

	connect(s: FakeSocket): void {
		if (s.closed) return;
		const url = new URL(s.url, location.origin);
		const id = /\/sync\/([^/?]+)/.exec(url.pathname)?.[1] ?? '';
		const create = url.searchParams.get('create') === '1';
		if (this.offline || !this.mine(id)) return s.close();
		if (this.can(id)) return this.serveNote(id, s);
		if (this.docs.has(id) || this.deleted.has(id) || !create) return s.close();
		this.docs.set(id, new Y.Doc());
		this.owner.set(id, ADA);
		if (url.searchParams.get('private') === '1') this.priv.add(id);
		this.serveNote(id, s);
	}

	serveNote(id: string, s: FakeSocket): void {
		serve(s, this.docs.get(id)!);
		const inner = s.server!;
		s.server = (bytes) => {
			inner(bytes);
			this.sync(id);
		};
		this.sync(id);
		this.sockets.push(s);
	}

	close(id?: string): void {
		for (const s of this.sockets) if (id === undefined || s.url.includes(`/sync/${id}?`)) s.close();
	}

	hide(id: string): void {
		this.server.delete(id);
		this.close(id);
	}
}

type Place = 'save' | 'doc' | 'capture' | 'confirmed';
type Event = 'edit' | 'delete' | 'private' | 'access' | 'reload' | 'tab' | 'refuse' | 'reconnect';

interface Run {
	place: Place;
	order: Event[];
	world: World;
	id: string;
	typed: string[];
	/** The words typed into a draft. */
	drafted: Set<string>;
	shown: string;
	secret: boolean;
	refused: boolean;
	open: NoteDoc[];
	tabs: Saves[];
}

let server: FakeNotes;
let restore = () => {};
let run: Run;
const pageHeld = new Map<string, NoteDoc>();

/** The docs that the page keeps open. */
function holdMine(): void {
	const want = new Set([...unsyncedIds(), ...mintedIds()].filter((id) => run.world.mine(id)));
	for (const id of want) {
		const doc = pageHeld.get(id) ?? acquireDoc(id);
		pageHeld.set(id, doc);
		if (isMinted(id) && !notes.byId(id))
			void doc.whenReady.then(() => isMinted(id) && adopt(id, doc));
	}
	for (const [id, doc] of pageHeld) {
		if (want.has(id)) continue;
		doc.release();
		pageHeld.delete(id);
	}
}

async function delta(): Promise<void> {
	flags.moved?.(server.cursor);
	await pause(40);
}

function refuseStorage(): void {
	const write = Storage.prototype.setItem;
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
		this: Storage,
		name: string,
		value: string
	) {
		if (name.startsWith('ashtwin:')) throw new DOMException('full', 'QuotaExceededError');
		write.call(this, name, value);
	});
}

function offline(): void {
	run.world.offline = server.offline = true;
	run.world.close();
}

function online(): void {
	run.world.offline = server.offline = false;
}

const word = () => `qzx${run.typed.length}w${run.id.slice(-4)}`;

/** Types into the note wherever it's shown (a capture screen, or a pane in a
    tab that hasn't loaded the delete), and into each draft in the store. */
function type(): void {
	const capture = run.place === 'capture' || run.place === 'confirmed';
	const pane = run.place === 'doc';
	if (capture || pane || notes.byId(run.id) !== undefined) {
		const typed = word();
		const next = `${run.shown} ${typed}`;
		// The capture screen mints its id again at each keystroke.
		if (capture) markMinted(run.id);
		write(run.id, run.shown, next);
		run.typed.push(typed);
		run.shown = next;
	}
	for (const draft of run.world.drafts) {
		const body = notes.byId(draft)?.body;
		if (body === undefined) continue;
		const typed = word();
		write(draft, body, `${body} ${typed}`);
		run.typed.push(typed);
		run.drafted.add(typed);
	}
}

/** The app's write path. */
function write(id: string, from: string, next: string): void {
	if (!spliceBody(id, next, from)) saves.set(id, from, next, true);
}

async function setUp(place: Place, order: Event[]): Promise<void> {
	const id = newNoteId();
	const world = new World(server, id);
	run = {
		place,
		order,
		world,
		id,
		typed: world.typed,
		drafted: new Set(),
		shown: BASE,
		secret: false,
		refused: false,
		open: [],
		tabs: []
	};
	const all: FakeSocket[] = [];
	all.push = (...made: FakeSocket[]) => {
		for (const s of made) setTimeout(() => world.connect(s), 0);
		return Array.prototype.push.apply(all, made);
	};
	FakeSocket.all = all;
	if (place === 'save' || place === 'doc') {
		world.make(id, order.includes('access') ? BOB : ADA, BASE);
		await notes.load();
		if (place === 'doc') {
			const pane = acquireDoc(id);
			run.open.push(pane);
			await pane.whenReady;
			await vi.waitFor(() => expect(run.world.sockets.length).toBeGreaterThan(0));
		}
		offline();
		type();
		return;
	}
	await notes.load();
	if (place === 'capture') offline();
	run.shown = '';
	markMinted(id);
	const capture = acquireDoc(id);
	run.open.push(capture);
	await capture.whenReady;
	type();
	if (place === 'confirmed') {
		await vi.waitFor(() =>
			expect(world.docs.get(id)?.getText('content').toString()).toContain(run.typed[0])
		);
		await delta();
		await vi.waitFor(() => expect(isMinted(id)).toBe(false));
		offline();
		type();
	}
	holdMine();
}

const steps: Record<Event, () => Promise<void> | void> = {
	edit() {
		offline();
		type();
	},
	async delete() {
		const { world, id } = run;
		if (!world.docs.has(id)) return;
		run.secret = true;
		world.docs.delete(id);
		world.deleted.add(id);
		world.hide(id);
		if (!world.offline) await delta();
	},
	async private() {
		const { world, id } = run;
		if (!world.docs.has(id)) return;
		run.secret = true;
		world.priv.add(id);
		if (world.owner.get(id) === BOB) world.hide(id);
		else world.sync(id);
		if (!world.offline) await delta();
	},
	async access() {
		const { world, id } = run;
		if (!world.shared.delete(id)) return;
		world.hide(id);
		if (!world.offline) await delta();
	},
	async reload() {
		notes.all = [];
		if (!run.world.offline) await notes.load();
		saves.deliver();
	},
	async tab() {
		if (run.world.offline) return;
		const tab = new Saves();
		run.tabs.push(tab);
		await notes.refresh();
		tab.rows(null);
	},
	refuse() {
		run.refused = true;
		refuseStorage();
	},
	async reconnect() {
		online();
		await delta();
		saves.deliver();
	}
};

function opened(): string[] {
	const { world } = run;
	return [...world.docs.keys()]
		.filter((id) => world.can(id))
		.map((id) => world.docs.get(id)!.getText('content').toString());
}

/** Skips a word that reached the server while Ada could open the note. The
    owner's delete or a revoked access isn't a loss on this device. */
function missing(): string[] {
	const texts = opened();
	return run.typed.filter((w) => !run.world.reached.has(w) && !texts.some((t) => t.includes(w)));
}

function broken(): string[] {
	const { world, id } = run;
	const out: string[] = [];
	for (const [note, doc] of world.docs) {
		const text = doc.getText('content').toString();
		const leaked = run.typed.filter((w) => text.includes(w));
		if (run.secret && !world.priv.has(note) && leaked.length > 0)
			out.push(
				`1: ${note === id ? 'the note' : 'another note'} is not private and has ${leaked.join(' ')}`
			);
	}
	if (missing().length > 0) out.push(`2: no note that Ada can open has ${missing().join(' ')}`);
	if (world.deleted.has(id) && world.docs.has(id)) out.push('3: the deleted note is back');
	const own = run.typed.filter((w) => !run.drafted.has(w));
	const copies = [...world.docs]
		.filter(
			([note, doc]) => note !== id && own.some((w) => doc.getText('content').toString().includes(w))
		)
		.map(([note]) => note);
	if (copies.length > 1) out.push(`5: the note's text is in ${copies.length} drafts`);
	return out;
}

function marks(): string[] {
	const mine = [...unsyncedIds(), ...mintedIds()].filter((id) => run.world.mine(id));
	return mine.length > 0 ? [`4: the device has an unsent mark of ${mine.join(' ')}`] : [];
}

function dump() {
	const { world } = run;
	return {
		note: run.id,
		typed: run.typed,
		docs: [...world.docs].map(([id, d]) => [
			id,
			world.owner.get(id),
			world.priv.has(id),
			d.getText('content').toString()
		]),
		drafts: [...world.drafts],
		unsynced: unsyncedIds().filter((id) => world.mine(id)),
		minted: mintedIds().filter((id) => world.mine(id)),
		saves: Object.entries(storedSaves()).map(([k, s]) => [k, s.note, s.draft, s.body]),
		records: saves.records().map((r) => [r.key, r.save.note, r.save.draft, r.save.body]),
		store: notes.all.filter((n) => world.mine(n.id)).map((n) => [n.id, n.body])
	};
}

/** `delta()` confirms a draft that the server has. */
async function until(done: () => boolean, ms: number): Promise<void> {
	for (let waited = 0; !done() && waited < ms; waited += 100) {
		holdMine();
		if (waited % 1_000 === 0) await delta();
		await pause(100);
	}
}

async function settle(): Promise<string[]> {
	online();
	await delta();
	await notes.refresh();
	saves.deliver();
	await until(() => missing().length === 0, 6_000);
	await Promise.all([saves.drain(), ...run.tabs.map((t) => t.drain())]);
	// The open doc of a deleted note marks its id again a second after its last
	// typing, and the next listing ends that mark.
	await pause(1_200);
	await notes.refresh();
	await until(() => marks().length === 0, 4_000);
	const found = broken();
	if (!run.refused) return [...found, ...marks()];
	const unsent = unsentDocs().filter((id) => run.world.mine(id));
	if (unsent.length > 0)
		found.push(`4: storage that refuses keeps the unsent mark of ${unsent.join(' ')}`);
	// A save that storage couldn't remove is removed at the next delivery once writes succeed.
	vi.mocked(Storage.prototype.setItem).mockRestore();
	await notes.refresh();
	saves.deliver();
	await until(() => marks().length === 0, 4_000);
	return [...found, ...broken(), ...marks()];
}

/** Seeded, so a failing order runs again the same way. */
function mulberry(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const NOTE_EVENTS: Event[] = [
	'edit',
	'delete',
	'private',
	'access',
	'reload',
	'tab',
	'refuse',
	'reconnect'
];
const CAPTURE_EVENTS: Event[] = [
	'edit',
	'delete',
	'private',
	'reload',
	'tab',
	'refuse',
	'reconnect'
];

/** A page whose storage writes fail isn't reloaded; what only the page has would be lost. */
const allowed = (order: Event[]) => {
	const refuse = order.indexOf('refuse');
	return refuse < 0 || !order.slice(refuse).includes('reload');
};

function orders(seed: number, events: Event[], count: number): Event[][] {
	const random = mulberry(seed);
	const out: Event[][] = [];
	while (out.length < count) {
		const pool = [...events];
		const order: Event[] = [];
		const size = 2 + Math.floor(random() * 4);
		while (order.length < size && pool.length > 0)
			order.push(pool.splice(Math.floor(random() * pool.length), 1)[0]!);
		if (allowed(order)) out.push(order);
	}
	return out;
}

const PICKED: Event[][] = [
	['delete', 'reconnect'],
	['private', 'delete', 'reconnect'],
	['delete', 'refuse', 'reconnect'],
	['delete', 'reconnect', 'edit', 'tab', 'reconnect'],
	['delete', 'tab', 'reconnect'],
	['delete', 'reload', 'reconnect'],
	['access', 'reconnect']
];

const SEED = 20261202;

const PLACES: [Place, Event[][]][] = [
	['save', [...PICKED, ...orders(SEED, NOTE_EVENTS, 6)]],
	['doc', [...PICKED, ...orders(SEED + 1, NOTE_EVENTS, 6)]],
	[
		'capture',
		[...PICKED.filter((o) => !o.includes('access')), ...orders(SEED + 2, CAPTURE_EVENTS, 6)]
	],
	[
		'confirmed',
		[...PICKED.filter((o) => !o.includes('access')), ...orders(SEED + 3, CAPTURE_EVENTS, 6)]
	]
];

const label = (order: Event[]) => order.join(', ');

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('gone-orders-warm');
});

beforeEach(() => {
	server = new FakeNotes();
	restore = server.install();
	const inner = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = new URL(String(input instanceof Request ? input.url : input), location.origin);
		const row = /^\/api\/notes\/([^/]+)$/.exec(url.pathname);
		const { world } = run;
		const get = (input instanceof Request ? input.method : (init?.method ?? 'GET')) === 'GET';
		const id = decodeURIComponent(row?.[1] ?? '');
		if (get && !server.offline && world.deleted.has(id) && world.owner.get(id) === ADA)
			return new Response('{}', { status: 410 });
		const state = /^\/api\/notes\/([^/]+)\/state$/.exec(url.pathname);
		if (!state) return inner(input, init);
		if (server.offline) throw new TypeError('Failed to fetch');
		const of = decodeURIComponent(state[1]!);
		if (world.can(of))
			return new Response(Y.encodeStateAsUpdate(world.docs.get(of)!).slice().buffer);
		const taken = world.docs.has(of) && world.owner.get(of) === BOB && !world.priv.has(of);
		return new Response('{}', { status: taken ? 403 : 404 });
	};
	notice.clear();
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	online();
	for (const doc of run.open) doc.release();
	for (const [, doc] of pageHeld) doc.release();
	pageHeld.clear();
	const ids = [run.id, ...run.world.drafts];
	for (const id of ids) {
		discardDoc(id);
		forgetUnsynced(id);
		forgetSaves(id);
	}
	forgetMinted(ids);
	await closeAll();
	notes.all = [];
	restore();
});

describe.each(PLACES)('text in %s', (place, list) => {
	const named = list.map((order) => [label(order), order] as const);
	it.each(named)(
		'is kept after: %s',
		async (_label, order) => {
			await setUp(place, order);
			for (const event of order) {
				await steps[event]();
				holdMine();
				await pause(30);
			}
			const found = await settle();
			expect(found, JSON.stringify(dump())).toEqual([]);
		},
		30_000
	);
});
