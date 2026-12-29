import * as encoding from 'lib0/encoding';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';

import { notice } from '$lib/app/notice.svelte';

import { acquireDoc, closeAll, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve, setUp, type FakeChain } from './encrypted-testing';
import { listedIds, unlist } from './listed';
import { bodyOf, logDoc, sealUpdate, type FakeLog } from './log-testing';
import { PACE, type UserKey } from './log-transport';
import { forgetMinted, mintedIds, newNoteId } from './minted';
import { saves } from './saves';
import { notes } from './store.svelte';
import { holdUnsynced } from './undelivered';
import {
	forgetSaves,
	forgetUnsynced,
	onUnsyncedChange,
	storedSaves,
	unsyncedIds
} from './unsynced';

const flags = vi.hoisted(() => ({
	chain: null as unknown,
	moved: null as ((cursor: number) => void) | null
}));

vi.mock('$lib/keys/state.svelte', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));

vi.mock('$lib/keys/sync', () => {
	interface Chain {
		currentKey(): unknown;
		keyFor(id: string): unknown;
		read(): Promise<void>;
	}
	const chain = () => flags.chain as Chain | null;
	return {
		chain: async () => chain(),
		currentKey: async () => chain()?.currentKey() ?? null,
		keyFor: async (id: string) => chain()?.keyFor(id) ?? null,
		readKeys: async () => void (await chain()?.read())
	};
});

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
			super(url, room, doc, { ...opts, disableBc: true, WebSocketPolyfill: socket });
		}
	}
	return { ...m, WebsocketProvider: Faked };
});

vi.hoisted(() =>
	localStorage.setItem('ashtwin:user', JSON.stringify({ id: 'u-ada', handle: 'ada' }))
);

const WAS = { ...PACE };
const BASE = 'one\ntwo\nthree';
const THEIRS = '\nfour';
/** The edit must be at the end of the text, where `THEIRS` goes too, so
    that an edit built on `THEIRS` depends on it. */
const EDITED = `${BASE}\nTWOSECRETTEXT`;
const MESSAGE_SYNC = 0;

let id = '';
let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};
let ends: (() => void)[] = [];
let before: { listed: string[]; minted: string[] } = { listed: [], minted: [] };

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function gate(): { wait: Promise<void>; open: () => void } {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => (open = resolve));
	return { wait, open };
}

interface Kind {
	make(): Promise<void>;
	/** Delays the doc's first sync until the call of what it returns. Call it
	    before the doc opens. */
	holdDoc(): () => void;
	/** Another device adds `THEIRS` at the end of the note. */
	post(): Promise<void>;
	state(seq: number | null): Promise<Uint8Array>;
	/** What the server has stored now. */
	stored(): () => Promise<string>;
}

function plain(): Kind {
	const doc = new Y.Doc();
	const versions: Uint8Array[] = [];
	let socket: FakeSocket | null = null;
	return {
		async make() {
			doc.getText('content').insert(0, BASE);
			versions.push(Y.encodeStateAsUpdate(doc));
			server.put(plainRow(id, { body: BASE, seq: 0 }));
		},
		holdDoc: () => () => {
			socket = FakeSocket.of(id) ?? null;
			if (socket) serve(socket, doc);
		},
		async post() {
			const before = Y.encodeStateVector(doc);
			const other = new Y.Doc();
			Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
			other.getText('content').insert(other.getText('content').length, THEIRS);
			const update = Y.encodeStateAsUpdate(other, before);
			Y.applyUpdate(doc, update);
			versions.push(Y.encodeStateAsUpdate(doc));
			if (!socket || socket.closed) return;
			const encoder = encoding.createEncoder();
			encoding.writeVarUint(encoder, MESSAGE_SYNC);
			syncProtocol.writeUpdate(encoder, update);
			socket.deliver(encoding.toUint8Array(encoder));
		},
		state: async (seq) => versions[seq ?? versions.length - 1]!,
		stored() {
			const text = doc.getText('content').toString();
			return async () => text;
		}
	};
}

function encrypted(): Kind {
	let theirs = new Y.Doc();
	const real = notes.state.bind(notes);
	return {
		async make() {
			theirs = await server.encrypted(id, key, BASE);
		},
		holdDoc() {
			const doc = gate();
			server.log.before = (call) => {
				if (call.kind !== 'pull') return;
				server.log.before = null;
				return doc.wait;
			};
			return doc.open;
		},
		post: () => server.types(id, key, theirs, THEIRS),
		state: (seq) => real(id, seq),
		stored() {
			const entries = server.log.row(id).entries.map((e) => ({ ...e }));
			const log = { row: () => ({ entries }) } as unknown as FakeLog;
			return async () => bodyOf(await logDoc(log, chain, id));
		}
	};
}

interface Left {
	doc: string;
	server: () => Promise<string>;
}

function watch(server: Kind['stored'], doc: NoteDoc): { left: Left | null } {
	const seen: { left: Left | null } = { left: null };
	let stored = false;
	ends.push(
		onUnsyncedChange(() => {
			const now = saved();
			if (stored && !now) seen.left = { doc: doc.content.toString(), server: server() };
			stored = now;
		})
	);
	return seen;
}

const saved = () => Object.values(storedSaves()).some((s) => s.note === id);

function holdSave(kind: Kind): () => void {
	const save = gate();
	vi.spyOn(notes, 'state').mockImplementation(async (_note, seq) => {
		await save.wait;
		return kind.state(seq);
	});
	return save.open;
}

async function left(seen: { left: Left | null }): Promise<{ doc: string; server: string }> {
	await vi.waitFor(() => expect(seen.left).not.toBeNull(), { timeout: 8000 });
	const { doc, server } = seen.left!;
	return { doc, server: await server() };
}

function hold(): NoteDoc {
	const doc = acquireDoc(id);
	ends.push(() => doc.release());
	return doc;
}

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('saves-orders-warm');
	holdUnsynced();
});

beforeEach(async () => {
	id = newNoteId();
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain, key } = await setUp(server));
	flags.chain = chain;
	notice.clear();
	before = { listed: listedIds(), minted: mintedIds() };
	vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
	for (const end of ends) end();
	ends = [];
	forgetSaves(id);
	for (const note of unsyncedIds()) forgetUnsynced(note);
	await closeAll();
	notes.all = [];
	restore();
	for (const note of listedIds()) if (!before.listed.includes(note)) unlist(note);
	forgetMinted(mintedIds().filter((note) => !before.minted.includes(note)));
	Object.assign(PACE, WAS);
	vi.restoreAllMocks();
});

type Event = 'doc' | 'save' | 'post';

const SAYS: Record<Event, string> = {
	doc: 'the doc pulls',
	save: 'the save pulls',
	post: 'another device posts'
};

const ORDERS: Event[][] = [
	['doc', 'save', 'post'],
	['doc', 'post', 'save'],
	['save', 'doc', 'post'],
	['save', 'post', 'doc'],
	['post', 'doc', 'save'],
	['post', 'save', 'doc']
];

describe.each([
	['a plain note', plain],
	['an encrypted note', encrypted]
])('a save of %s that is made before its doc syncs', (_name, kindOf) => {
	it.each(ORDERS.map((order) => [order.map((e) => SAYS[e]).join(', then '), order] as const))(
		'only leaves storage once the doc and the server have its edit: %s',
		async (_order, order) => {
			const kind = kindOf();
			await kind.make();
			await notes.load();
			const steps: Record<Event, () => unknown> = {
				doc: kind.holdDoc(),
				save: holdSave(kind),
				post: () => kind.post()
			};
			const doc = hold();
			const seen = watch(kind.stored, doc);
			saves.set(id, BASE, EDITED);
			void saves.drain();
			await vi.waitFor(() => expect(notes.state).toHaveBeenCalled());
			for (const event of order) {
				await steps[event]();
				await pause(30);
			}
			const at = await left(seen);
			expect(at.doc).toContain('TWOSECRETTEXT');
			expect(at.server).toContain('TWOSECRETTEXT');
		}
	);
});

describe.each([
	['a plain note', plain],
	['an encrypted note', encrypted]
])('a save of %s whose doc is synced', (_name, kindOf) => {
	it.each([
		['another device posts, then the save is made', true],
		['the save is made, then another device posts', false]
	])(
		'builds on the doc with no pull, and leaves storage once the server has its edit: %s',
		async (_order, first) => {
			const kind = kindOf();
			await kind.make();
			await notes.load();
			const synced = kind.holdDoc();
			const doc = hold();
			synced();
			await doc.whenSynced;
			const state = vi.spyOn(notes, 'state');
			const seen = watch(kind.stored, doc);
			if (first) await kind.post();
			saves.set(id, BASE, EDITED);
			void saves.drain();
			if (!first) await kind.post();
			const at = await left(seen);
			expect(at.doc).toContain('TWOSECRETTEXT');
			expect(at.server).toContain('TWOSECRETTEXT');
			expect(state).not.toHaveBeenCalled();
		}
	);
});

describe('a save of an encrypted note whose pull had an entry that the server keeps from the doc', () => {
	it('stays stored, and leaves once the doc has the entry and the server has the edit', async () => {
		const theirs = await server.encrypted(id, key, BASE);
		await notes.load();
		const before = Y.encodeStateVector(theirs);
		theirs.getText('content').insert(theirs.getText('content').length, THEIRS);
		const entry = Y.encodeStateAsUpdate(theirs, before);
		const state = vi.spyOn(notes, 'state').mockResolvedValue(Y.encodeStateAsUpdate(theirs));
		const kind = encrypted();
		const openDoc = kind.holdDoc();
		const doc = hold();
		const seen = watch(kind.stored, doc);
		saves.set(id, BASE, EDITED);
		void saves.drain();
		await vi.waitFor(() => expect(state).toHaveBeenCalled());
		openDoc();
		// The second call checks whether the server refuses the note.
		await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(2), { timeout: 5000 });
		await pause(50);
		expect(saved()).toBe(true);
		expect(doc.content.toString()).not.toContain('TWOSECRETTEXT');
		expect(await kind.stored()()).not.toContain('TWOSECRETTEXT');
		server.log.postNow(id, await sealUpdate(key, id, entry));
		const at = await left(seen);
		expect(at.doc).toContain('TWOSECRETTEXT');
		expect(at.server).toContain('TWOSECRETTEXT');
	});
});
