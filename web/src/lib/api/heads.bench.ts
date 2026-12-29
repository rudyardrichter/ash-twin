// A listing decrypts the head of each encrypted row before the store has it.

import { bench, describe, vi } from 'vitest';

import { makeBody, rng, title } from '$lib/bench/corpus';
import { encrypt, headKey, hkdfKey, keyId } from '$lib/keys/aead';
import { text } from '$lib/keys/encode';

import { base64 } from './base64';
import type { WireNote } from './client';
import { take } from './rows';

const chain = vi.hoisted(() => ({ now: null as unknown }));

vi.mock('$lib/keys/state.svelte', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));

vi.mock('$lib/keys/sync', () => ({ chain: async () => chain.now }));

const USER = 'u-bench';
const ROWS = 1_000;
const STAMP = '2026-01-01T00:00:00.000Z';

const user = await hkdfKey(new Uint8Array(32).fill(7));
const id = await keyId(user);
const key = await headKey(user);
chain.now = {
	user: USER,
	setUp: true,
	keyFor: (asked: string) => (asked === id ? user : null),
	recordOf: () => ({}),
	read: async () => {}
};

const rand = rng(0x4ead5);
const rows: WireNote[] = await Promise.all(
	Array.from({ length: ROWS }, async (_, i) => {
		const note = `bench${String(i).padStart(8, '0')}`;
		// About 2 KB of text, like the notes of the bench corpus.
		const body = `${makeBody(rand, i, ROWS)}\n${makeBody(rand, i, ROWS)}`;
		const head = { title: title(i), titled: true, tags: ['inbox'], body, images: {} };
		const what = { kind: 'head', note, through: 3 } as const;
		const sealed = await encrypt(key, id, what, text(JSON.stringify(head)));
		return {
			id: note,
			owner: USER,
			title: '',
			body: '',
			tags: [],
			created_at: STAMP,
			updated_at: STAMP,
			private: true,
			encrypted: true,
			seq: 4,
			head_seq: 4,
			head: base64(sealed)
		};
	})
);

describe('heads', () => {
	bench(`decrypt/${ROWS}`, async () => {
		const { notes } = await take(rows);
		if (notes.length !== ROWS) throw new Error(`decrypted ${notes.length} of ${ROWS} heads`);
	});
});
