import '../../routes/layout.css';
import '$lib/styles/tokens.css';
import '$lib/styles/base.css';
import '$lib/styles/menu.css';

import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keys } from '$lib/keys/state.svelte';
import { FakeNotes, plainRow, setUp, type FakeChain } from '$lib/notes/encrypted-testing';
import { listed } from '$lib/notes/listed';
import type { UserKey } from '$lib/notes/log-transport';
import { newNoteId } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';

import Readers from './Readers.svelte';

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

vi.hoisted(() =>
	localStorage.setItem('ashtwin:user', JSON.stringify({ id: 'u-ada', handle: 'ada' }))
);

const LINE = "An encrypted note can't be shared yet. Copy it into a new note to share it.";

let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};
let host: HTMLElement;
let comp: Record<string, unknown> | null = null;
let id = '';

const rows = () => [...host.querySelectorAll('.opt')].map((b) => b.textContent.trim());
const row = (word: string) =>
	[...host.querySelectorAll<HTMLButtonElement>('.opt')].find((b) => b.textContent.trim() === word)!;
const chosen = () => host.querySelector('.opt.chosen')?.textContent.trim();
const toNote = (method: string, path: string) =>
	server.asked.filter((a) => a.method === method && a.path.startsWith(`/api/notes/${id}/${path}`));

async function open() {
	host = document.createElement('div');
	host.className = 'menu-card';
	host.style.width = '340px';
	document.body.append(host);
	comp = mount(Readers, {
		target: host,
		props: {
			get note() {
				return notes.byId(id)!;
			},
			asks: () => undefined
		}
	});
	await new Promise((r) => setTimeout(r));
	flushSync();
}

beforeEach(async () => {
	id = newNoteId();
	server = new FakeNotes();
	restore = server.install();
	({ chain, key } = await setUp(server));
	keys.on = chain.on = true;
	flags.chain = chain;
	notes.self = 'u-ada';
});

afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	notes.all = [];
	notes.self = null;
	keys.on = false;
	restore();
});

describe('the readers control, on a device that has on', () => {
	it('makes a note private, and the note stays plaintext on the server', async () => {
		server.put(plainRow(id, { title: 'Kelp beds', body: 'kelp grows' }));
		await notes.load();
		await open();
		expect(rows()).toEqual(['public', 'Private, not encrypted', 'people']);

		await userEvent.click(row('Private, not encrypted'));
		await vi.waitFor(() => expect(chosen()).toBe('Private, not encrypted'));
		await vi.waitFor(() => expect(notes.byId(id)?.private).toBe(true));
		await new Promise((r) => setTimeout(r, 60));

		expect(server.plain.get(id)).toMatchObject({ private: true });
		expect(server.row(id)).not.toHaveProperty('encrypted');
		expect(server.log.rows.has(id)).toBe(false);
		expect(server.asked.filter((a) => a.path.includes('/encrypted'))).toEqual([]);
		expect(notes.byId(id)).not.toHaveProperty('encrypted');
		expect(notes.form(id)).toBe('plain');
		expect(listed(id)).toBe(false);
	});

	it('says that an encrypted note is encrypted, offers no way to share it or make it public, and asks the server nothing', async () => {
		await server.encrypted(id, key, 'tide tables');
		await notes.load();
		await open();

		expect(rows()).toEqual(['Encrypted']);
		expect(chosen()).toBe('Encrypted');
		expect(host.querySelector('.sealed')?.textContent.trim()).toBe(LINE);
		expect(host.querySelector('.under')).toBeNull();
		await userEvent.click(row('Encrypted'));
		await new Promise((r) => setTimeout(r, 30));
		expect([...toNote('GET', 'readers'), ...toNote('PUT', 'readers')]).toEqual([]);
	});

	it('says that a note is encrypted when its encrypted row says that it is public', async () => {
		await server.encrypted(id, key, 'tide tables');
		server.lies.set(id, { ...server.row(id), private: false });
		await notes.load();
		expect(notes.byId(id)).toMatchObject({ encrypted: true, private: false });
		await open();
		expect(rows()).toEqual(['Encrypted']);
		expect(chosen()).toBe('Encrypted');
		expect(host.querySelector('.sealed')?.textContent.trim()).toBe(LINE);
	});

	it('says "private" for a private note on a device that does not have on', async () => {
		keys.on = false;
		server.put(plainRow(id, { title: 'Kelp beds', private: true }));
		await notes.load();
		await open();
		expect(rows()).toEqual(['public', 'private', 'people']);
		expect(chosen()).toBe('private');
	});
});
