import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { signedIn } from '$lib/auth/session.svelte';
import { tellKeys } from '$lib/keys/state.svelte';

import { createPrivate } from './create';
import { acquireDoc, closeAll, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve, setUp, type FakeChain } from './encrypted-testing';
import { enlist, listed, listedIds, unlist } from './listed';
import { bodyOf, logDoc, logHead } from './log-testing';
import { PACE, type UserKey } from './log-transport';
import { forgetMinted, isMinted, markMinted, mintedIds, newNoteId } from './minted';
import { SharedList } from './shared-list';
import { notes } from './store.svelte';
import { Device, keysOf, pageStorage } from './tabs-testing';
import type { NewNote, Note } from './types';
import { holdUndelivered } from './undelivered';
import { forgetUnsynced, isUnsynced, unsyncedIds } from './unsynced';

const flags = vi.hoisted(() => ({ chain: null as unknown }));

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
		chain: async () => {
			if (flags.chain instanceof Error) throw flags.chain;
			return chain();
		},
		currentKey: async () => chain()?.currentKey() ?? null,
		keyFor: async (id: string) => chain()?.keyFor(id) ?? null,
		readKeys: async () => void (await chain()?.read())
	};
});

vi.mock('$lib/api/feed', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/api/feed')>()),
	follow: () => () => {}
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

/** Long enough that no ciphertext has it by chance. */
const MARK = 'qzxwvcreatemark';
const TITLE = `Kelp ${MARK}`;
const WAS = { ...PACE };

let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};
const held: NoteDoc[] = [];
let before: { listed: string[]; minted: string[] } = { listed: [], minted: [] };

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logBody = async (id: string) => bodyOf(await logDoc(server.log, chain, id));

function leaks(): string[] {
	const out = server.asked.flatMap((a) =>
		JSON.stringify(a).includes(MARK) ? [`${a.method} ${a.path}`] : []
	);
	for (const s of FakeSocket.all) if (s.text().includes(MARK)) out.push(`a socket: ${s.url}`);
	return out;
}

function hold(id: string): NoteDoc {
	const doc = acquireDoc(id);
	held.push(doc);
	return doc;
}

async function typeInto(doc: NoteDoc, text: string) {
	await doc.whenReady;
	doc.content.insert(doc.content.length, text);
}

async function reload() {
	for (const doc of held.splice(0)) doc.release();
	await closeAll();
	notes.all = [];
	await notes.load();
	await holdUndelivered();
}

beforeAll(async () => {
	await chunk.docHas('create-warm');
});

beforeEach(async () => {
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	FakeSocket.all = [];
	server = new FakeNotes();
	restore = server.install();
	({ chain, key } = await setUp(server));
	chain.on = true;
	flags.chain = chain;
	notes.self = 'u-ada';
	before = { listed: listedIds(), minted: mintedIds() };
	await notes.load();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const doc of held.splice(0)) doc.release();
	await closeAll();
	const mine = mintedIds().filter((id) => !before.minted.includes(id));
	for (const id of [...mine, ...unsyncedIds()]) forgetUnsynced(id);
	forgetMinted(mine);
	for (const id of listedIds()) if (!before.listed.includes(id)) unlist(id);
	notes.all = [];
	notes.self = null;
	restore();
	Object.assign(PACE, WAS);
});

describe('a private create on a device that has on', () => {
	it('makes the note on the device, and encrypts its title and its text before it sends them', async () => {
		const asked = server.asked.length;
		const note = await createPrivate(TITLE);
		expect(server.asked.length).toBe(asked);
		expect(listed(note.id)).toBe(true);
		expect(isMinted(note.id)).toBe(true);
		expect(notes.byId(note.id)).toMatchObject({
			title: TITLE,
			titled: true,
			private: true,
			encrypted: true
		});

		const doc = hold(note.id);
		await typeInto(doc, `the ${MARK} grows`);
		await vi.waitFor(async () => expect(await logBody(note.id)).toBe(`the ${MARK} grows`));
		await vi.waitFor(async () =>
			expect(await logHead(server.log, chain, note.id)).toMatchObject({ title: TITLE })
		);
		expect(server.log.posts[0]).toMatchObject({ create: true, through: -1 });
		expect(server.asks('POST', /^\/api\/notes$/)).toEqual([]);
		expect(FakeSocket.all.filter((s) => s.url.includes(note.id))).toEqual([]);
		expect(leaks()).toEqual([]);
	});

	it('has its title in the row when its doc is ready, and stores it when no pane holds the doc', async () => {
		chain.now = null;
		const note = await createPrivate(TITLE);
		const doc = hold(note.id);
		await doc.whenReady;
		expect(notes.byId(note.id)).toMatchObject({ title: TITLE, titled: true });
		expect(doc.meta.get('title')).toBe(TITLE);
		doc.release();
		held.splice(0);
		await vi.waitFor(async () => expect((await chunk.docHas(note.id)).empty).toBe(false));
		await reload();
		expect(notes.byId(note.id)).toMatchObject({ title: TITLE, encrypted: true });
	});

	it('cleans the title as a typed title is cleaned', async () => {
		const note = await createPrivate(`  Kelp [[and]]   ${MARK} `);
		expect(note.title).toBe(`Kelp and ${MARK}`);
		const doc = hold(note.id);
		await vi.waitFor(() => expect(doc.meta.get('title')).toBe(`Kelp and ${MARK}`));
	});

	it('keeps the note on the device while the device cannot send, and creates it once it can', async () => {
		chain.now = null;
		const note = await createPrivate(TITLE);
		const doc = hold(note.id);
		await typeInto(doc, `first ${MARK}`);
		await pause(60);
		expect(server.log.rows.has(note.id)).toBe(false);
		expect(isUnsynced(note.id)).toBe(true);

		chain.now = key;
		tellKeys('send');
		await vi.waitFor(async () => expect(await logBody(note.id)).toBe(`first ${MARK}`));
		await vi.waitFor(() => expect(isUnsynced(note.id)).toBe(false));
		expect(leaks()).toEqual([]);
	});

	it('creates the note encrypted after a reload before its first post, with the title that it was given', async () => {
		// A public note with the title; a private note is in another namespace.
		server.put(plainRow(newNoteId(), { title: TITLE }));
		await notes.load();
		chain.now = null;
		const note = await createPrivate(TITLE);
		await typeInto(hold(note.id), `before the reload ${MARK}`);
		await vi.waitFor(() => expect(isUnsynced(note.id)).toBe(true));

		await reload();
		expect(notes.byId(note.id)).toMatchObject({
			title: TITLE,
			titled: true,
			private: true,
			encrypted: true
		});
		const doc = hold(note.id);
		await typeInto(doc, ` and after ${MARK}`);
		chain.now = key;
		tellKeys('send');
		await vi.waitFor(async () =>
			expect(await logBody(note.id)).toBe(`before the reload ${MARK} and after ${MARK}`)
		);
		await vi.waitFor(async () =>
			expect(await logHead(server.log, chain, note.id)).toMatchObject({ title: TITLE })
		);
		expect(leaks()).toEqual([]);
	});

	it('sends what the person typed during a setup that ends while they type', async () => {
		chain.now = null;
		const note = await createPrivate(TITLE);
		const doc = hold(note.id);
		await typeInto(doc, `one ${MARK}`);
		chain.now = key;
		tellKeys('send');
		for (const word of [' two', ' three', ' four']) {
			doc.content.insert(doc.content.length, word);
			await pause(3);
		}
		await vi.waitFor(async () => expect(await logBody(note.id)).toBe(`one ${MARK} two three four`));
		await vi.waitFor(() => expect(isUnsynced(note.id)).toBe(false));
		expect(leaks()).toEqual([]);
	});

	it('sends everything once the network comes back while the create is on its way', async () => {
		const gate: { drop: (() => void) | null } = { drop: null };
		server.log.before = (call) => {
			if (call.kind !== 'post') return;
			server.log.before = null;
			return new Promise<void>((_, reject) => {
				gate.drop = () => reject(new TypeError('Failed to fetch'));
			});
		};
		const note = await createPrivate(TITLE);
		const doc = hold(note.id);
		await typeInto(doc, `one ${MARK}`);
		await vi.waitFor(() => expect(gate.drop).not.toBeNull());
		doc.content.insert(doc.content.length, ' two');
		server.offline = true;
		gate.drop?.();
		await pause(30);
		doc.content.insert(doc.content.length, ' three');
		server.offline = false;
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(async () => expect(await logBody(note.id)).toBe(`one ${MARK} two three`));
		await vi.waitFor(() => expect(isUnsynced(note.id)).toBe(false));
		expect(leaks()).toEqual([]);
	});

	it('sends everything when the answer of its create was lost', async () => {
		const real = globalThis.fetch;
		let lost = false;
		globalThis.fetch = async (input, init) => {
			const answer = await real(input, init);
			const create = init?.method === 'POST' && String(input).endsWith('/encrypted');
			if (!create || lost) return answer;
			lost = true;
			throw new TypeError('Failed to fetch');
		};
		const note = await createPrivate(TITLE);
		const doc = hold(note.id);
		await typeInto(doc, `one ${MARK}`);
		await vi.waitFor(() => expect(lost).toBe(true));
		doc.content.insert(doc.content.length, ' two');
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(async () => expect(await logBody(note.id)).toBe(`one ${MARK} two`));
		globalThis.fetch = real;
		expect(leaks()).toEqual([]);
	});

	it('sends the note after a sign-in that follows a lost session', async () => {
		const real = globalThis.fetch;
		let refused = false;
		globalThis.fetch = async (input, init) => {
			const create = init?.method === 'POST' && String(input).endsWith('/encrypted');
			if (!create || refused) return real(input, init);
			refused = true;
			return new Response(JSON.stringify({ error: 'sign in' }), { status: 401 });
		};
		const note = await createPrivate(TITLE);
		const doc = hold(note.id);
		await typeInto(doc, `one ${MARK}`);
		await vi.waitFor(() => expect(refused).toBe(true));
		doc.content.insert(doc.content.length, ' two');
		await pause(40);
		expect(server.log.rows.has(note.id)).toBe(false);
		signedIn();
		await vi.waitFor(async () => expect(await logBody(note.id)).toBe(`one ${MARK} two`));
		globalThis.fetch = real;
		expect(leaks()).toEqual([]);
	});

	it('creates an encrypted note from a note that this device has as encrypted, also without on', async () => {
		const from = await createPrivate(TITLE);
		chain.on = false;
		const made = await createPrivate(`Promoted ${MARK}`, from.id);
		expect(listed(made.id)).toBe(true);
		expect(server.asks('POST', /^\/api\/notes$/)).toEqual([]);
		expect(leaks()).toEqual([]);
	});

	it('sends nothing when storage refuses the list of encrypted notes', async () => {
		const write = Storage.prototype.setItem;
		vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
			this: Storage,
			name: string,
			value: string
		) {
			if (name.startsWith('ashtwin:encrypted'))
				throw new DOMException('full', 'QuotaExceededError');
			write.call(this, name, value);
		});
		const create = vi.spyOn(notes, 'create');
		await expect(createPrivate(TITLE)).rejects.toThrow('storage refused the note');
		expect(create).not.toHaveBeenCalled();
		expect(leaks()).toEqual([]);
	});
});

describe('tab A creates while tab B writes the list from a stale copy, and A closes before it sends', () => {
	function encryptedList(): string {
		const probe = `probe-${newNoteId()}`;
		enlist(probe);
		const [key] = keysOf('ashtwin:encrypted', probe);
		unlist(probe);
		return key!.slice(0, -probe.length - 1);
	}

	it('a private note: a new page creates it encrypted, and nothing of it goes out in plaintext', async () => {
		chain.now = null;
		const name = encryptedList();
		const b = new Device(pageStorage).open();
		const theirs = b.run(() => new SharedList(name, true));
		const note = await createPrivate(TITLE);
		await typeInto(hold(note.id), `the ${MARK} text`);
		await vi.waitFor(() => expect(isUnsynced(note.id)).toBe(true));
		const other = newNoteId();
		b.run(() => theirs.add(other));
		try {
			expect(new SharedList(name, true).has(note.id)).toBe(true);
			await reload();
			expect(notes.byId(note.id)).toMatchObject({ title: TITLE, encrypted: true });
			hold(note.id);
			chain.now = key;
			tellKeys('send');
			await vi.waitFor(async () => expect(await logBody(note.id)).toBe(`the ${MARK} text`));
			await vi.waitFor(async () =>
				expect(await logHead(server.log, chain, note.id)).toMatchObject({ title: TITLE })
			);
			expect(FakeSocket.all.filter((s) => s.url.includes(note.id))).toEqual([]);
			expect(leaks()).toEqual([]);
		} finally {
			localStorage.removeItem(`${name}/${other}`);
		}
	});

	it('a capture: a new page creates it', async () => {
		const b = new Device(pageStorage).open();
		const theirs = b.run(() => new SharedList('ashtwin:minted'));
		const id = newNoteId();
		markMinted(id);
		await typeInto(hold(id), `a capture ${MARK}`);
		const other = newNoteId();
		b.run(() => theirs.add(other));
		try {
			expect(new SharedList('ashtwin:minted').has(id)).toBe(true);
			await reload();
			expect(notes.byId(id)?.body).toBe(`a capture ${MARK}`);
			const socket = FakeSocket.of(id)!;
			expect(new URL(socket.url).searchParams.get('create')).toBe('1');
			const created = new Y.Doc();
			serve(socket, created);
			await vi.waitFor(() =>
				expect(created.getText('content').toString()).toBe(`a capture ${MARK}`)
			);
		} finally {
			localStorage.removeItem(`ashtwin:minted/${other}`);
		}
	});
});

describe('a private create on a device that does not have on', () => {
	it('is the REST create, which makes a private note that is not encrypted', async () => {
		chain.on = false;
		const made: NewNote[] = [];
		vi.spyOn(notes, 'create').mockImplementation(async (input) => {
			made.push(input);
			return { ...plainRow(newNoteId(), { title: input.title }), private: true } as Note;
		});
		const note = await createPrivate(TITLE);
		expect(made).toEqual([{ title: TITLE, private: true }]);
		expect(listed(note.id)).toBe(false);
		expect(server.log.posts).toEqual([]);
	});

	it('is the REST create with no user, as on a server without accounts', async () => {
		flags.chain = null;
		const create = vi.spyOn(notes, 'create').mockResolvedValue(plainRow(newNoteId()) as Note);
		await createPrivate(TITLE);
		expect(create).toHaveBeenCalledWith({ title: TITLE, private: true });
	});

	it('creates nothing when the keychain does not open', async () => {
		flags.chain = new Error('the keychain does not open');
		const create = vi.spyOn(notes, 'create');
		await expect(createPrivate(TITLE)).rejects.toThrow('the keychain does not open');
		expect(create).not.toHaveBeenCalled();
	});
});
