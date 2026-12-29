// This measures, and doesn't test, what an image costs the page's main thread,
// with the largest bench corpus in the store. Run it with
//
//   VITE_MEASURE=1 npx vitest run --project client src/lib/blobs/main-thread.svelte.spec.ts
//
// Nothing records the numbers, so compare two builds on one machine, one run
// right after the other.

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { flushSync, mount, unmount } from 'svelte';
import { cdp } from 'vitest/browser';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { makeBody, makeCorpus, rng } from '$lib/bench/corpus';
import { acquireDoc, closeAll, flushStore, type NoteDoc } from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import { FakeNotes, FakeSocket, plainRow, serve, setUp } from '$lib/notes/encrypted-testing';
import ImageBlock from '$lib/notes/ImageBlock.svelte';
import { listedIds, unlist } from '$lib/notes/listed';
import { PACE as LOG_PACE, type UserKey } from '$lib/notes/log-transport';
import { parseBlocks, type Block } from '$lib/notes/md';
import { newNoteId } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import { forgetUnsynced, unsyncedIds } from '$lib/notes/unsynced';

import { FakeBlobs, lineOf, sealedImage, wipeImages } from './blob-testing';
import { BLOB_ROUTE } from './cache';
import { makeField } from './fields';
import { items, readItems } from './images-db';
import { pasted, unpasted } from './items';
import { hashPrefix, MAX_BLOB_BYTES } from './name';
import { pasteMedia } from './paste';
import { drain } from './upload';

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
	const { FakeSocket } = await import('$lib/notes/encrypted-testing');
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

type Bytes = Uint8Array<ArrayBuffer>;
type Kind = 'p' | 'e';

const CORPUS = 10_000;
const PASTES = 5;
const TYPING = 8;
const OPENS = 20;
const IMAGES = 10;
const FAST = { push: 50, snapshot: 200, quiet: 100 };
const UPLOAD_MS = 150;
/** The bytes worker takes about this long on an image of 10 MiB. */
const SEAL_MS = 200;

const on = import.meta.env.VITE_MEASURE === '1';
const run = `imt-${Date.now()}`;
/** The server only makes an encrypted note at an id that `newNoteId` could have minted. */
const minted = new Map<string, string>();
function idOf(tag: string): string {
	if (!tag.startsWith('e')) return `${run}-${tag}`;
	const id = minted.get(tag) ?? newNoteId();
	minted.set(tag, id);
	return id;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = rng(0x1a6e);
const text = (i: number) => `${makeBody(rand, i, CORPUS)}\n${makeBody(rand, i + 1, CORPUS)}`;
const median = (all: number[]) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;
const most = (all: number[]) => Math.max(0, ...all);
const ms = (n: number) => n.toFixed(2).padStart(10);

let server: FakeNotes;
let blobs: FakeBlobs;
let key: UserKey;
const restore: (() => void)[] = [];
const plain = new Map<string, Y.Doc>();

const TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(bytes: Bytes, from: number, to: number): number {
	let c = 0xffffffff;
	for (let i = from; i < to; i++) c = TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

const W = 3200;
const H = 3200;
const BLOCK = 65_535;

/** A PNG of `MAX_BLOB_BYTES` that decodes: gray pixels in stored deflate
    blocks, and a private chunk that fills the rest. `pad` is where that
    chunk's data starts. */
function largePng(): { bytes: Bytes; pad: number; padEnd: number } {
	const raw = H * (W + 1);
	const blocks = Math.ceil(raw / BLOCK);
	const zlen = 2 + raw + 5 * blocks + 4;
	const fixed = 8 + 25 + (12 + zlen) + 12;
	const padLen = MAX_BLOB_BYTES - fixed - 12;
	const bytes = new Uint8Array(MAX_BLOB_BYTES);
	const view = new DataView(bytes.buffer);
	let at = 0;
	const head = (type: string, len: number) => {
		view.setUint32(at, len);
		for (let i = 0; i < 4; i++) bytes[at + 4 + i] = type.charCodeAt(i);
		at += 8;
	};
	const tail = (len: number) => {
		view.setUint32(at, crc32(bytes, at - len - 4, at));
		at += 4;
	};
	bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	at = 8;
	head('IHDR', 13);
	view.setUint32(at, W);
	view.setUint32(at + 4, H);
	bytes.set([8, 0, 0, 0, 0], at + 8);
	at += 13;
	tail(13);
	head('vpAd', padLen);
	const pad = at;
	at += padLen;
	tail(padLen);
	head('IDAT', zlen);
	const z = at;
	bytes[at++] = 0x78;
	bytes[at++] = 0x01;
	let a = 1;
	let b = 0;
	let done = 0;
	while (done < raw) {
		const len = Math.min(BLOCK, raw - done);
		bytes[at++] = done + len === raw ? 1 : 0;
		view.setUint16(at, len, true);
		view.setUint16(at + 2, ~len & 0xffff, true);
		at += 4;
		for (let i = 0; i < len; i++) {
			// Each row starts with the filter byte 0.
			const v = (done + i) % (W + 1) === 0 ? 0 : ((done + i) * 31) & 0xff;
			bytes[at++] = v;
			a += v;
			b += a;
			if ((i & 0xfff) === 0xfff) {
				a %= 65_521;
				b %= 65_521;
			}
		}
		a %= 65_521;
		b %= 65_521;
		done += len;
	}
	view.setUint32(at, ((b << 16) | a) >>> 0);
	at += 4;
	if (at - z !== zlen) throw new Error('the deflate stream has another length');
	tail(zlen);
	head('IEND', 0);
	tail(0);
	if (at !== MAX_BLOB_BYTES) throw new Error(`the image has ${at} bytes`);
	return { bytes, pad, padEnd: pad + padLen };
}

let large: ReturnType<typeof largePng>;
let made = 0;

/** Another image of the same size: other bytes in the private chunk. */
function nextLarge(): File {
	const { bytes, pad, padEnd } = large;
	new DataView(bytes.buffer).setFloat64(pad, Math.random() + made++);
	new DataView(bytes.buffer).setUint32(padEnd, crc32(bytes, pad - 4, padEnd));
	return new File([bytes.slice()], 'large.png', { type: 'image/png' });
}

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

/** The longest task of the main thread, read as the longest gap between the
    tasks of a message channel that posts to itself. */
function watch(): { longest(): number; stop(): number } {
	const { port1, port2 } = new MessageChannel();
	let last = performance.now();
	let longest = 0;
	let going = true;
	port1.onmessage = () => {
		const now = performance.now();
		longest = Math.max(longest, now - last);
		last = now;
		if (going) port2.postMessage(0);
	};
	port2.postMessage(0);
	return {
		longest: () => longest,
		stop() {
			going = false;
			port1.close();
			return longest;
		}
	};
}

async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const start = performance.now();
	while (!(await done())) {
		if (performance.now() - start > 60_000) throw new Error(`waited a minute for ${what}`);
		await sleep(10);
	}
}

function answer(id: string): void {
	const socket = FakeSocket.of(id);
	const doc = plain.get(id);
	if (socket && doc && socket.readyState === socket.CONNECTING) serve(socket, doc);
}

function plainNote(id: string, body: string): void {
	const doc = new Y.Doc();
	doc.getText('content').insert(0, body);
	plain.set(id, doc);
	server.plain.set(id, plainRow(id, { body }));
}

/** A small image that decodes: the 4x2 PNG, with other bytes after its end. */
async function small(seed: number): Promise<{ name: string; bytes: Bytes }> {
	const png = Uint8Array.from(
		atob(
			'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAIAAADwyuo0AAAAEklEQVR42mPcYqPBAANMDEgAABsaARwkQK35AAAAAElFTkSuQmCC'
		),
		(c) => c.charCodeAt(0)
	);
	const bytes = new Uint8Array(png.length + 8);
	bytes.set(png);
	new DataView(bytes.buffer).setFloat64(png.length, seed + 0.5);
	return { name: `${await hashPrefix(bytes)}-4x2.png`, bytes };
}

interface Paste {
	line: number[];
	lineWall: number[];
	sent: number[];
	sentWall: number[];
}

const noPaste = (): Paste => ({ line: [], lineWall: [], sent: [], sentWall: [] });

async function paste(note: string, out: Paste): Promise<void> {
	const host = document.createElement('div');
	document.body.append(host);
	const view = new EditorView({
		parent: host,
		state: EditorState.create({ doc: '', extensions: [pasteMedia({ note: () => note })] })
	});
	const data = new DataTransfer();
	data.items.add(nextLarge());
	await sleep(50);
	const lag = watch();
	const start = performance.now();
	view.contentDOM.dispatchEvent(
		new ClipboardEvent('paste', { clipboardData: data, cancelable: true })
	);
	await until(() => view.state.doc.toString().includes('.png)'), 'the line of the paste');
	out.line.push(lag.longest());
	out.lineWall.push(performance.now() - start);
	await until(async () => (await readItems()).length === 0, 'the pass of the paste');
	out.sent.push(lag.stop());
	out.sentWall.push(performance.now() - start);
	view.destroy();
	host.remove();
	await sleep(200);
}

interface Typed {
	own: number[];
	longest: number[];
	count: number[];
}

const noTyping = (): Typed => ({ own: [], longest: [], count: [] });

async function type(
	id: string,
	doc: NoteDoc,
	done: () => boolean,
	out: Typed,
	least = 25
): Promise<void> {
	const lag = watch();
	let count = 0;
	while (count < least || (!done() && count < 2_000)) {
		const start = performance.now();
		doc.content.insert(doc.content.length, 'x');
		flushStore(id);
		out.own.push(performance.now() - start);
		count++;
		await sleep(4);
	}
	out.longest.push(lag.stop());
	out.count.push(count);
}

function spinner(): { spin(ms: number): Promise<void>; end(): void } {
	const code = `onmessage = (e) => {
		const end = performance.now() + e.data;
		let x = 0;
		while (performance.now() < end) x++;
		postMessage(x);
	};`;
	const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
	return {
		spin: (ms) =>
			new Promise((resolve) => {
				worker.onmessage = () => resolve();
				worker.postMessage(ms);
			}),
		end: () => worker.terminate()
	};
}

interface Times {
	all: number[];
	wall: number[];
}

type Shape = 'pi' | 'pn' | 'ei' | 'en';
const SHAPES: Shape[] = ['pi', 'pn', 'ei', 'en'];
const lines = new Map<string, string[]>();

/** One open of a note as a pane makes it: the entry, and a block for each
    image line of the row. */
async function open(id: string, first: boolean, times: Times): Promise<void> {
	const target = document.createElement('div');
	document.body.append(target);
	const apps: Record<string, unknown>[] = [];
	const held: NoteDoc[] = [];
	let wall = 0;
	const all = await during(async () => {
		const start = performance.now();
		const doc = acquireDoc(id);
		held.push(doc);
		for (const line of lines.get(id) ?? []) {
			const block = parseBlocks(line)[0] as Extract<Block, { kind: 'image' }>;
			apps.push(mount(ImageBlock, { target, props: { block, note: id, attrs: {} } }));
		}
		flushSync();
		if (first) answer(id);
		await doc.whenReady;
		wall = performance.now() - start;
	});
	times.all.push(all);
	times.wall.push(wall);
	// The images of a first open are drawn, and kept, before the note closes.
	await sleep(first ? 120 : 40);
	for (const app of apps) void unmount(app);
	target.remove();
	for (const doc of held) doc.release();
	await sleep(10);
}

async function opens(first: boolean): Promise<Record<Shape, Times>> {
	const none = (): Times => ({ all: [], wall: [] });
	const times: Record<Shape, Times> = { pi: none(), pn: none(), ei: none(), en: none() };
	for (let i = 1; i <= OPENS; i++) {
		// In turn, so that a drift of the machine counts for each shape.
		const order = SHAPES.map((_, k) => SHAPES[(k + i) % SHAPES.length]!);
		for (const shape of order) await open(idOf(`${shape}${i}`), first, times[shape]);
	}
	return times;
}

describe.skipIf(!on)('the main thread, with images', () => {
	beforeAll(async () => {
		await cdp().send('Performance.enable');
		await chunk.docHas(`${run}-warm`);
		await wipeImages();
		await items();
		server = new FakeNotes();
		restore.push(server.install());
		blobs = new FakeBlobs();
		restore.push(blobs.install());
		const fakes = globalThis.fetch;
		// A browser sends a blob off the main thread, so the fake responds to a
		// large upload without a read of the body.
		globalThis.fetch = async (input, init) => {
			const body = init?.body;
			const large = init?.method === 'PUT' && body instanceof Blob && body.size > 1_000_000;
			if (!large || !String(input).startsWith(BLOB_ROUTE)) return fakes(input, init);
			await sleep(UPLOAD_MS);
			const name = String(input).slice(BLOB_ROUTE.length);
			return new Response(JSON.stringify({ name }), { status: 201 });
		};
		restore.push(() => void (globalThis.fetch = fakes));
		const set = await setUp(server);
		flags.chain = set.chain;
		key = set.key;
		blobs.newest = key.id;
		for (const n of makeCorpus(CORPUS)) server.plain.set(n.id, n);
		plainNote(idOf('p0'), text(0));
		await server.encrypted(idOf('e0'), key, text(0));
		let seed = 0;
		for (let i = 1; i <= OPENS; i++) {
			const body = text(i);
			const images = await Promise.all(Array.from({ length: IMAGES }, () => small(seed++)));
			const withLines = `${body}\n${images.map((img) => lineOf(img.name)).join('\n')}`;
			const fields: Record<string, string> = {};
			for (const img of images) {
				blobs.objects.set(img.name.slice(0, 32), img.bytes);
				const value = await sealedImage(key, img.bytes);
				const hash = await hashPrefix(value);
				blobs.objects.set(hash, value);
				const field = await makeField(idOf(`ei${i}`), key, hash, img.name.slice(0, 32));
				fields[field.name.slice('image:'.length)] = field.value;
			}
			const names = images.map((img) => lineOf(img.name));
			lines.set(idOf(`pi${i}`), names);
			lines.set(idOf(`ei${i}`), names);
			plainNote(idOf(`pi${i}`), withLines);
			plainNote(idOf(`pn${i}`), body);
			await server.encrypted(idOf(`ei${i}`), key, withLines, { images: fields });
			await server.encrypted(idOf(`en${i}`), key, body);
		}
		await notes.load();
		expect(notes.all.length).toBe(CORPUS + 2 + 4 * OPENS);
		large = largePng();
	}, 180_000);

	afterAll(async () => {
		for (const id of unsyncedIds()) forgetUnsynced(id);
		await closeAll();
		notes.all = [];
		for (const f of restore.reverse()) f();
		for (const id of listedIds()) unlist(id);
		await wipeImages();
	});

	it('prints the cost of a paste, of typing during an upload, and of an open', async () => {
		const was = { ...LOG_PACE };
		Object.assign(LOG_PACE, FAST);
		// A paste reads the image's size for the name, so the image must decode.
		const decoded = await createImageBitmap(nextLarge());
		expect([decoded.width, decoded.height]).toEqual([W, H]);
		decoded.close();

		const idle: number[] = [];
		const pastes: Record<Kind, Paste> = { p: noPaste(), e: noPaste() };
		for (let round = 0; round < PASTES; round++) {
			const lag = watch();
			await sleep(400);
			idle.push(lag.stop());
			const order: Kind[] = round % 2 === 0 ? ['p', 'e'] : ['e', 'p'];
			for (const kind of order) await paste(idOf(`${kind}0`), pastes[kind]);
		}

		const doc = acquireDoc(idOf('e0'));
		await doc.whenSynced;
		await sleep(1_000);
		const empty = noTyping();
		const beside = noTyping();
		const sealing = noTyping();
		const pass: number[] = [];
		const worker = spinner();
		const second = spinner();
		const large = async (): Promise<{ name: string; bytes: Bytes }> => {
			const bytes = new Uint8Array(await nextLarge().arrayBuffer());
			return { name: `${await hashPrefix(bytes)}-${W}x${H}.png`, bytes };
		};
		// The control for `sealing` is the write of a paste and two workers at work,
		// with no pass.
		const control = async () => {
			const img = await large();
			const write = await pasted(img.name, img.bytes, idOf('e0'), false);
			await sleep(100);
			let spun = false;
			void second.spin(SEAL_MS);
			void worker.spin(SEAL_MS).then(() => (spun = true));
			await type(idOf('e0'), doc, () => spun, beside, 70);
			await unpasted(write);
			await sleep(300);
		};
		const seal = async () => {
			const img = await large();
			await pasted(img.name, img.bytes, idOf('e0'), false);
			await sleep(100);
			let sent = false;
			void drain().then(() => (sent = true));
			await type(idOf('e0'), doc, () => sent, sealing);
			await until(async () => (await readItems()).length === 0, 'the pass during typing');
			await sleep(300);
		};
		for (let round = 0; round < TYPING; round++) {
			await type(idOf('e0'), doc, () => true, empty);
			await sleep(300);
			// Alternate the order, since the garbage that one round allocates is
			// collected during the next.
			for (const f of round % 2 === 0 ? [control, seal] : [seal, control]) await f();
		}
		worker.end();
		second.end();
		for (let round = 0; round < PASTES; round++) {
			const img = await large();
			await pasted(img.name, img.bytes, idOf('e0'), false);
			await sleep(200);
			const waits = await during(() => sleep(UPLOAD_MS + 600));
			pass.push((await during(() => drain().then(() => sleep(600)))) - waits);
			await sleep(200);
		}
		doc.release();

		const first = await opens(true);
		const later = await opens(false);
		Object.assign(LOG_PACE, was);

		const two = (name: string, a: number, b: number) => `${name.padEnd(46)}${ms(a)}${ms(b)}`;
		const three = (name: string, pick: (t: Typed) => number) =>
			`${name.padEnd(46)}${ms(pick(empty))}${ms(pick(beside))}${ms(pick(sealing))}`;
		const four = (name: string, t: Record<Shape, Times>, pick: (x: Times) => number[]) =>
			`${name.padEnd(34)}${SHAPES.map((s) => ms(median(pick(t[s])))).join('')}`;
		const out = [
			`main thread, ms, corpus ${CORPUS}, an image of ${MAX_BLOB_BYTES} bytes`,
			'',
			`a paste, medians of ${PASTES}${''.padEnd(26)}     plain encrypted`,
			two('longest task, until the line', median(pastes.p.line), median(pastes.e.line)),
			two('wall clock, until the line', median(pastes.p.lineWall), median(pastes.e.lineWall)),
			two('longest task, until the outbox is empty', median(pastes.p.sent), median(pastes.e.sent)),
			two(
				'wall clock, until the outbox is empty',
				median(pastes.p.sentWall),
				median(pastes.e.sentWall)
			),
			`${'longest task of an idle page'.padEnd(46)}${ms(median(idle))}`,
			'',
			`a typed character in an encrypted note${''.padEnd(8)}     empty   workers   sealing`,
			three('its own task, median', (t) => median(t.own)),
			three('its own task, longest', (t) => most(t.own)),
			three('longest task of the page, median of rounds', (t) => median(t.longest)),
			three('characters in a round, median', (t) => median(t.count)),
			`${'all tasks of one pass for the image'.padEnd(46)}${ms(median(pass))}`,
			'',
			`an open until the text is ready, medians of ${OPENS}`,
			`${''.padEnd(34)}  plain+10     plain    enc+10       enc`,
			four('first open, all tasks', first, (x) => x.all),
			four('first open, wall clock', first, (x) => x.wall),
			four('later open, all tasks', later, (x) => x.all),
			four('later open, wall clock', later, (x) => x.wall)
		];
		console.log(`\n${out.join('\n')}\n`);
		expect(pastes.e.sent).toHaveLength(PASTES);
	}, 600_000);
});
