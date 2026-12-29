// Measures, and doesn't test, how long the page's main thread is busy for a
// typed character and for opening a note, encrypted beside plain. Run it with
//
//   VITE_MEASURE=1 npx vitest run --project client src/lib/notes/main-thread.svelte.spec.ts
//
// Compare two builds on one machine, back to back. The server is in the page,
// so its work counts for both kinds of note.

import { cdp } from 'vitest/browser';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { makeBody, makeCorpus, rng } from '$lib/bench/corpus';

import { acquireDoc, closeAll, flushStore, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve, setUp } from './encrypted-testing';
import { listedIds, unlist } from './listed';
import { PACE } from './log-transport';
import { newNoteId } from './minted';
import { notes } from './store.svelte';
import { forgetUnsynced, unsyncedIds } from './unsynced';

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

const CORPUS = 10_000;
const OPENS = 30;
/** Each group gets its push, and the burst its snapshot, as 2.5 s of typing at
    10 characters a second do. */
const GROUPS = 5;
const GROUP = 5;
const BURST = GROUPS * GROUP;
const FAST = { push: 50, snapshot: 200, quiet: 100 };
const AFTER_PUSH_MS = 90;
const AFTER_BURST_MS = 350;
const ROUNDS = 15;

type Kind = 'p' | 'e';

const on = import.meta.env.VITE_MEASURE === '1';
const run = `mt-${Date.now()}`;
/** The server only makes an encrypted note at an id that it could have minted. */
const minted: string[] = [];
const idOf = (kind: Kind, i: number): string =>
	kind === 'p' ? `${run}-p${i}` : (minted[i] ??= newNoteId());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = rng(0x7e57);
const text = (i: number) => `${makeBody(rand, i, CORPUS)}\n${makeBody(rand, i + 1, CORPUS)}`;
const median = (all: number[]) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;
const ms = (n: number) => n.toFixed(2).padStart(9);

let server: FakeNotes;
let restore = () => {};
const plain = new Map<string, Y.Doc>();

async function busy(): Promise<number> {
	const { metrics } = await cdp().send('Performance.getMetrics');
	const task = metrics.find((m) => m.name === 'TaskDuration');
	return (task?.value ?? 0) * 1000;
}

/** The main thread's time for the tasks that run while `f` does. */
async function during(f: () => Promise<unknown>): Promise<number> {
	const before = await busy();
	await f();
	return (await busy()) - before;
}

function answer(id: string): void {
	const socket = FakeSocket.of(id);
	const doc = plain.get(id);
	if (socket && doc && socket.readyState === socket.CONNECTING) serve(socket, doc);
}

interface Times {
	call: number[];
	wall: number[];
	all: number[];
}

type Until = 'ready' | 'synced';

/** A first open has no copy in IndexedDB, so the doc is only ready after the
    server's answer. */
async function open(id: string, until: Until, first: boolean, times: Times): Promise<void> {
	const held: NoteDoc[] = [];
	let wall = 0;
	const all = await during(async () => {
		const start = performance.now();
		const doc = acquireDoc(id);
		times.call.push(performance.now() - start);
		held.push(doc);
		if (first) answer(id);
		await doc.whenReady;
		if (until === 'synced') {
			answer(id);
			await doc.whenSynced;
		}
		wall = performance.now() - start;
	});
	times.all.push(all);
	times.wall.push(wall);
	// Lets IndexedDB store what a first open got before the doc closes.
	await sleep(30);
	for (const doc of held) doc.release();
	await sleep(10);
}

async function opens(until: Until, first: boolean): Promise<Record<Kind, Times>> {
	const times: Record<Kind, Times> = {
		p: { call: [], wall: [], all: [] },
		e: { call: [], wall: [], all: [] }
	};
	for (let i = 1; i <= OPENS; i++) {
		// The two kinds in turn, so that a drift of the machine counts for both.
		const order: Kind[] = i % 2 === 0 ? ['p', 'e'] : ['e', 'p'];
		for (const kind of order) await open(idOf(kind, i), until, first, times[kind]);
	}
	return times;
}

/** One burst of typing into an open doc, and the pushes and the snapshot that
    follow it. With no doc, the same waits. */
async function burst(id: string | null, doc: NoteDoc | null, key: number[]): Promise<number> {
	return during(async () => {
		for (let group = 0; group < GROUPS; group++) {
			for (let i = 0; i < GROUP; i++) {
				if (id && doc) {
					const start = performance.now();
					doc.content.insert(doc.content.length, 'x');
					flushStore(id);
					key.push(performance.now() - start);
				}
				await sleep(4);
			}
			await sleep(AFTER_PUSH_MS);
		}
		await sleep(AFTER_BURST_MS);
	});
}

describe.skipIf(!on)('the main thread', () => {
	beforeAll(async () => {
		await cdp().send('Performance.enable');
		await chunk.docHas(`${run}-warm`);
		server = new FakeNotes();
		restore = server.install();
		const { chain, key } = await setUp(server);
		flags.chain = chain;
		for (const n of makeCorpus(CORPUS)) server.plain.set(n.id, n);
		for (let i = 0; i <= OPENS; i++) {
			const body = text(i);
			await server.encrypted(idOf('e', i), key, body);
			const doc = new Y.Doc();
			doc.getText('content').insert(0, body);
			plain.set(`${run}-p${i}`, doc);
			server.plain.set(`${run}-p${i}`, plainRow(`${run}-p${i}`, { body }));
		}
		await notes.load();
		expect(notes.all.length).toBe(CORPUS + 2 * (OPENS + 1));
	}, 120_000);

	afterAll(async () => {
		for (const id of unsyncedIds()) forgetUnsynced(id);
		await closeAll();
		notes.all = [];
		restore();
		for (const id of listedIds()) unlist(id);
	});

	it('prints the time for a typed character and for an open', async () => {
		const first = await opens('synced', true);
		const ready = await opens('ready', false);
		const synced = await opens('synced', false);

		const docs: Record<Kind, NoteDoc> = {
			p: acquireDoc(idOf('p', 0)),
			e: acquireDoc(idOf('e', 0))
		};
		answer(`${run}-p0`);
		await Promise.all([docs.p.whenSynced, docs.e.whenSynced]);
		const was = { ...PACE };
		Object.assign(PACE, FAST);
		await sleep(1_500);
		const key: Record<Kind, number[]> = { p: [], e: [] };
		const typed: Record<Kind | 'idle', number[]> = { p: [], e: [], idle: [] };
		for (let round = 0; round < ROUNDS; round++) {
			typed.idle.push(await burst(null, null, []));
			const order: Kind[] = round % 2 === 0 ? ['p', 'e'] : ['e', 'p'];
			for (const kind of order) typed[kind].push(await burst(idOf(kind, 0), docs[kind], key[kind]));
		}
		docs.p.release();
		docs.e.release();
		Object.assign(PACE, was);
		const idle = median(typed.idle);
		const each = (kind: Kind) => (median(typed[kind]) - idle) / BURST;

		const row = (name: string, p: number[], e: number[]) =>
			`${name.padEnd(36)}${ms(median(p))}  ${ms(median(e))}`;
		const lines = [
			`main thread, ms, medians, corpus ${CORPUS}, note of 2 KB`,
			`${''.padEnd(36)}    plain  encrypted`,
			row('typed character, its own task', key.p, key.e),
			`${'typed character, all tasks'.padEnd(36)}${ms(each('p'))}  ${ms(each('e'))}`,
			row('open, the task of the call', ready.p.call, ready.e.call),
			row('first open to ready, all tasks', first.p.all, first.e.all),
			row('first open to ready, wall clock', first.p.wall, first.e.wall),
			row('later open to ready, all tasks', ready.p.all, ready.e.all),
			row('later open to ready, wall clock', ready.p.wall, ready.e.wall),
			row('later open to synced, all tasks', synced.p.all, synced.e.all),
			row('later open to synced, wall clock', synced.p.wall, synced.e.wall)
		];
		console.log(`\n${lines.join('\n')}\n`);
		expect(key.e.length).toBe(ROUNDS * BURST);
	}, 300_000);
});
