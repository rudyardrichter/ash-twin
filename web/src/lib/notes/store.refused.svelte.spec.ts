import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { dropRejection } from '$lib/app/errors';
import { notice } from '$lib/app/notice.svelte';

import { closeAll } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, setUp, type FakeChain } from './encrypted-testing';
import { unlist } from './listed';
import { PACE, type UserKey } from './log-transport';
import { newNoteId } from './minted';
import { saves } from './saves';
import { notes } from './store.svelte';
import { forgetSaves, forgetUnsynced } from './unsynced';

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
		chain: async () => chain(),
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

const WAS = { ...PACE };
let id = '';
let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};

beforeAll(async () => {
	notes.follow();
	await chunk.docHas('store-refused-warm');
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
});

afterEach(async () => {
	vi.useRealTimers();
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetSaves(id);
	forgetUnsynced(id);
	Object.assign(PACE, WAS);
});

describe('an encrypted row that the server sends with `refused`', () => {
	/** The device never opened the note, so its id isn't listed. */
	async function aMinuteAfterTheRow() {
		await server.encrypted(id, key, 'low tide', { title: 'Tides', tags: ['sea'] });
		server.lies.set(id, { ...server.row(id)!, refused: 'keys' });
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		await notes.load();
		expect(notes.byId(id)).toMatchObject({ body: 'low tide', tags: ['sea'] });
		expect(notes.form(id)).not.toBe('plain');
		await vi.advanceTimersByTimeAsync(60_000);
		vi.useRealTimers();
		const rechecked = () => expect(notes.form(id)).toBe('plain');
		const kept = dropRejection('a store that keeps the row encrypted has no sign of a recheck');
		await vi.waitFor(rechecked, { timeout: 1000 }).catch(kept);
	}

	it('does not become a plaintext row with the text that the device decrypted', async () => {
		await aMinuteAfterTheRow();
		expect(notes.byId(id)).toMatchObject({ body: 'low tide', tags: ['sea'] });
		expect(notes.byId(id)?.encrypted).toBe(true);
		expect(notes.form(id)).not.toBe('plain');
	});

	it("doesn't send a tag of the note in the clear when the person then adds a tag", async () => {
		await aMinuteAfterTheRow();
		// The tag row builds its list from the store's row.
		saves.setTags(id, [...(notes.byId(id)?.tags ?? []), 'shore']);
		await saves.drain();
		expect(server.asks('PUT', new RegExp(`^/api/notes/${id}$`))).toEqual([]);
	});
});
