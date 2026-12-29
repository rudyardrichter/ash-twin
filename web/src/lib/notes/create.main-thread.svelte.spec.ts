// Run this measure with
//
//   VITE_MEASURE=1 npx vitest run --project client src/lib/notes/create.main-thread.svelte.spec.ts
//
// The server is in the page, so the times of the REST and the encrypted create
// include its work.

import { cdp } from 'vitest/browser';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { makeCorpus } from '$lib/bench/corpus';

import { createPrivate } from './create';
import { acquireDoc, closeAll, flushStore, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeNotes, FakeSocket, serve, setUp } from './encrypted-testing';
import { listedIds, unlist } from './listed';
import { PACE } from './log-transport';
import { forgetMinted, markMinted, mintedIds, newNoteId } from './minted';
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
const ROUNDS = 30;
/** The first push of the new note goes out in this window, and a create's post with it. */
const AFTER_MS = 300;
const FAST = { push: 50, snapshot: 200, quiet: 100 };

type Kind = 'p' | 'm' | 'e';

interface Times {
	call: number[];
	ready: number[];
	wall: number[];
	key: number[];
	after: number[];
}

const on = import.meta.env.VITE_MEASURE === '1';
const run = `cmt-${Date.now()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const median = (all: number[]) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;
const ms = (n: number) => n.toFixed(2).padStart(9);

let server: FakeNotes;
let restore = () => {};
let mintedBefore: string[] = [];

async function busy(): Promise<number> {
	const { metrics } = await cdp().send('Performance.getMetrics');
	const task = metrics.find((m) => m.name === 'TaskDuration');
	return (task?.value ?? 0) * 1000;
}

async function during(f: () => Promise<unknown>): Promise<number> {
	const before = await busy();
	await f();
	return (await busy()) - before;
}

function answer(id: string, title: string): void {
	const socket = FakeSocket.of(id);
	if (!socket || socket.readyState !== socket.CONNECTING) return;
	const doc = new Y.Doc();
	doc.getMap('meta').set('title', title);
	serve(socket, doc);
}

/** What `newNote` does, with the title written when the doc is ready. */
function minted(title: string): { id: string } {
	const id = newNoteId();
	markMinted(id);
	const stamp = new Date().toISOString();
	notes.insertLocal({ id, title, body: '', tags: [], created_at: stamp, updated_at: stamp });
	const handle = chunk.acquireDoc(id);
	void handle.whenReady.then((doc) => doc.meta.set('title', title)).finally(() => handle.release());
	return { id };
}

async function once(kind: Kind, i: number, times: Times): Promise<void> {
	const title = `Measure ${run} ${kind} ${i}`;
	let doc: NoteDoc | null = null;
	let id = '';
	let wall = 0;
	const ready = await during(async () => {
		const start = performance.now();
		const made =
			kind === 'e'
				? createPrivate(title)
				: kind === 'm'
					? Promise.resolve(minted(title))
					: notes.create({ title });
		times.call.push(performance.now() - start);
		id = (await made).id;
		doc = acquireDoc(id);
		if (kind === 'p') answer(id, title);
		await doc.whenReady;
		wall = performance.now() - start;
	});
	times.ready.push(ready);
	times.wall.push(wall);
	const typed = doc as NoteDoc | null;
	if (!typed) throw new Error('no doc');
	const after = await during(async () => {
		const start = performance.now();
		typed.content.insert(0, 'x');
		flushStore(id);
		times.key.push(performance.now() - start);
		await sleep(AFTER_MS);
	});
	times.after.push(after);
	typed.release();
	await sleep(20);
}

describe.skipIf(!on)('the main thread at a create', () => {
	beforeAll(async () => {
		await cdp().send('Performance.enable');
		await chunk.docHas(`${run}-warm`);
		server = new FakeNotes();
		server.creates = true;
		restore = server.install();
		const { chain } = await setUp(server);
		chain.on = true;
		flags.chain = chain;
		notes.self = 'u-ada';
		mintedBefore = mintedIds();
		for (const n of makeCorpus(CORPUS)) server.plain.set(n.id, n);
		await notes.load();
		expect(notes.all.length).toBe(CORPUS);
	}, 120_000);

	afterAll(async () => {
		await closeAll();
		const mine = mintedIds().filter((id) => !mintedBefore.includes(id));
		for (const id of [...mine, ...unsyncedIds()]) forgetUnsynced(id);
		forgetMinted(mine);
		for (const id of listedIds()) unlist(id);
		notes.all = [];
		notes.self = null;
		restore();
	});

	it('prints the time of a create and of the first typed character', async () => {
		const was = { ...PACE };
		Object.assign(PACE, FAST);
		const times: Record<Kind, Times> = {
			p: { call: [], ready: [], wall: [], key: [], after: [] },
			m: { call: [], ready: [], wall: [], key: [], after: [] },
			e: { call: [], ready: [], wall: [], key: [], after: [] }
		};
		const idle: number[] = [];
		for (let i = 0; i < ROUNDS; i++) {
			idle.push(await during(() => sleep(AFTER_MS)));
			// reversed each round, so a drift in machine speed affects every kind equally
			const order: Kind[] = i % 2 === 0 ? ['p', 'm', 'e'] : ['e', 'm', 'p'];
			for (const kind of order) await once(kind, i, times[kind]);
		}
		Object.assign(PACE, was);
		const quiet = median(idle);
		const row = (name: string, p: number[], m: number[], e: number[]) =>
			`${name.padEnd(46)}${ms(median(p))}  ${ms(median(m))}  ${ms(median(e))}`;
		const lines = [
			`main thread, ms, medians of ${ROUNDS}, corpus ${CORPUS}`,
			`${''.padEnd(46)}     REST     mint  encrypted`,
			row('create, the task of the call', times.p.call, times.m.call, times.e.call),
			row(
				'create to a doc that takes typing, all tasks',
				times.p.ready,
				times.m.ready,
				times.e.ready
			),
			row(
				'create to a doc that takes typing, wall clock',
				times.p.wall,
				times.m.wall,
				times.e.wall
			),
			row('first typed character, its own task', times.p.key, times.m.key, times.e.key),
			row(
				'first typed character, all tasks after it',
				...((['p', 'm', 'e'] as const).map((k) => times[k].after.map((t) => t - quiet)) as [
					number[],
					number[],
					number[]
				])
			)
		];
		console.log(`\n${lines.join('\n')}\n`);
		expect(times.e.key.length).toBe(ROUNDS);
	}, 600_000);
});
