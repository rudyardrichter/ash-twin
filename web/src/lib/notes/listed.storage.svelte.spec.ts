import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { notice } from '$lib/app/notice.svelte';

import { closeAll } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, setUp, type FakeChain } from './encrypted-testing';
import { listed, unlist } from './listed';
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
	await chunk.docHas('listed-storage-warm');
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
	vi.restoreAllMocks();
	vi.useRealTimers();
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetSaves(id);
	forgetUnsynced(id);
	Object.assign(PACE, WAS);
});

describe('a note whose entry in the list storage refused', () => {
	it('does not become a plaintext note when the server then sends a plaintext row for it', async () => {
		await server.encrypted(id, key, 'low tide', { title: 'Tides', tags: ['sea'] });
		await notes.load();
		expect(notes.byId(id)).toMatchObject({ body: 'low tide', tags: ['sea'], encrypted: true });
		expect(listed(id)).toBe(false);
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
		saves.setTags(id, [...(notes.byId(id)?.tags ?? []), 'shore']);
		expect(listed(id)).toBe(true);
		expect(saves.holdsTags(id)).toBe(true);
		expect(notes.form(id)).toBe('encrypted');

		server.lies.set(id, { ...plainRow(id, { title: 'Tides', tags: ['sea'] }) });
		await notes.refetch(id);

		expect(listed(id)).toBe(true);
		expect(notes.form(id)).not.toBe('plain');
	});

	it('does not become a plaintext note when storage took its entry and only refused its tag write', async () => {
		await server.encrypted(id, key, 'low tide', { title: 'Tides', tags: ['sea'] });
		await notes.load();
		const write = Storage.prototype.setItem;
		vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
			this: Storage,
			name: string,
			value: string
		) {
			if (name.startsWith('ashtwin:tags')) throw new DOMException('full', 'QuotaExceededError');
			write.call(this, name, value);
		});
		saves.setTags(id, [...(notes.byId(id)?.tags ?? []), 'shore']);
		expect(listed(id)).toBe(true);
		expect(saves.holdsTags(id)).toBe(true);

		server.lies.set(id, { ...plainRow(id, { title: 'Tides', tags: ['sea'] }) });
		await notes.refetch(id);

		expect(listed(id)).toBe(true);
		expect(notes.form(id)).not.toBe('plain');
	});
});
