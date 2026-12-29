import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeAll } from './docs.svelte';
import { FakeNotes, plainRow, setUp, signer, endProof } from './encrypted-testing';
import { listed, unlist } from './listed';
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

vi.hoisted(() =>
	localStorage.setItem('ashtwin:user', JSON.stringify({ id: 'u-ada', handle: 'ada' }))
);

function random(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WRITE = Storage.prototype.setItem;
let refusing = false;
let server: FakeNotes;
let restore = () => {};
let id = '';

type Step = 'tags' | 'refuse' | 'take' | 'plain' | 'ended' | 'gone' | 'encrypted';
const STEPS: Step[] = ['tags', 'refuse', 'take', 'plain', 'ended', 'gone', 'encrypted'];

/** The server only returns rows that it could send without the person's key. */
async function step(s: Step, n: number) {
	if (s === 'tags') saves.setTags(id, [...(notes.byId(id)?.tags ?? []), `t${n}`]);
	else if (s === 'refuse' || s === 'take') refusing = s === 'refuse';
	else if (s === 'encrypted') server.lies.delete(id);
	else if (s === 'gone') {
		server.lies.set(id, plainRow(`${id}-other`));
		await notes.refresh();
		return;
	} else {
		const ended = s === 'ended' ? await endProof(await signer(), id, 99) : undefined;
		server.lies.set(id, plainRow(id, { title: 'Tides', private: true, ended }));
	}
	if (s !== 'tags') await notes.refetch(id).catch(() => null);
}

beforeEach(async () => {
	refusing = false;
	vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
		this: Storage,
		name: string,
		value: string
	) {
		if (refusing && name.startsWith('ashtwin:'))
			throw new DOMException('full', 'QuotaExceededError');
		WRITE.call(this, name, value);
	});
	server = new FakeNotes();
	restore = server.install();
	const { chain, key } = await setUp(server);
	flags.chain = chain;
	id = newNoteId();
	await server.encrypted(id, key, 'low tide', { title: 'Tides', tags: ['sea'] });
	await notes.load();
});

afterEach(async () => {
	vi.restoreAllMocks();
	await closeAll();
	notes.all = [];
	restore();
	unlist(id);
	forgetSaves(id);
	forgetUnsynced(id);
});

describe('the list of encrypted notes', () => {
	it.each(Array.from({ length: 32 }, (_, seed) => seed))(
		'keeps a note while the save queue has a write for it, run %i',
		async (seed) => {
			const next = random(seed);
			const run: Step[] = [];
			for (let n = 0; n < 14; n++) {
				const s = STEPS[Math.floor(next() * STEPS.length)]!;
				run.push(s);
				const was = listed(id);
				await step(s, n);
				expect(listed(id) || !was || !saves.writes(id), run.join(' ')).toBe(true);
			}
		}
	);
});
