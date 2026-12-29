import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import type { WireNote } from '$lib/api/client';
import { ROW } from '$lib/api/parse';
import { image, lineOf } from '$lib/blobs/blob-testing';
import { pasted } from '$lib/blobs/items';
import { Outbox } from '$lib/blobs/pass';
import { EVERY, World } from '$lib/blobs/pass-testing';
import { keys } from '$lib/keys/state.svelte';

import { acquireDoc, type NoteDoc } from './docs.svelte';
import * as chunk from './docs-chunk';
import { FakeSocket, USER } from './encrypted-testing';
import { NEIGHBORS_LIES, ROW_LIES } from './liar-testing';
import { saves } from './saves';
import { notes } from './store.svelte';

const flags = vi.hoisted(() => ({ chain: null as unknown }));

vi.mock('$lib/keys/state.svelte', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true,
	ENCRYPTS_EXISTING: true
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

/** Long enough that no ciphertext has it by chance. */
const DIARY = 'qzxwvdiarymark';
const SECRET = 'qzxwvsecretmark';
const LINK = `Secret ${SECRET}`;

type Row = 'E' | 'N' | 'P';
const ROWS: Row[] = ['E', 'N', 'P'];

/** By design, a malicious server can get a waiting note's image in plaintext
    with a row that says the note is public or shared. Another person's
    private note is only in the corpus when shared. */
const PLAIN_BY_DESIGN = new Set(['P private', 'P shared', 'P owner']);

let w: World;
let outbox: Outbox;
let held: NoteDoc[] = [];
let n = 0;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

function docOf(body: string, title: string, tags: string[]): Y.Doc {
	const ydoc = new Y.Doc();
	ydoc.getText('content').insert(0, body);
	ydoc.getMap('meta').set('title', title);
	ydoc.getMap('meta').set('tags', tags);
	return ydoc;
}

async function corpus() {
	const ids: Record<Row, string> = { E: w.id(), N: w.id(), P: w.id() };
	const diary = { title: `Diary ${DIARY}`, tags: [`t${DIARY}`] };
	await w.server.encrypts(ids.N, w.key, docOf(`hidden ${SECRET}`, LINK, []), { title: LINK });
	const body = `see [[${LINK}]] and ${DIARY}`;
	await w.server.encrypts(ids.E, w.key, docOf(body, diary.title, diary.tags), diary);
	const img = await image(`liar-${n++}`);
	w.plain(ids.P, lineOf(img.name), { private: true });
	await notes.load();
	await pasted(img.name, img.bytes, ids.P, false);
	const doc = acquireDoc(ids.E);
	held.push(doc);
	await doc.whenSynced;
	return { ids, img };
}

/** notes.load() doesn't await its neighbors request. */
async function reload() {
	const asked = w.server.asks('GET', /^\/api\/neighbors/).length;
	await notes.load();
	await vi.waitFor(() =>
		expect(w.server.asks('GET', /^\/api\/neighbors/).length).toBeGreaterThan(asked)
	);
	await pause(20);
}

async function act(ids: Record<Row, string>) {
	const from = w.server.asked.length;
	const puts = w.blobs.puts.length;
	const held = notes.all.some((row) => row.titled !== false && row.title === LINK);
	if (!notes.byTitle(LINK)) await notes.discover(LINK, ids.E);
	const e = notes.byId(ids.E);
	if (e) {
		saves.setTags(ids.E, [...e.tags, `more${DIARY}`]);
		chunk.spliceBody(ids.E, `${e.body} more ${DIARY}`, e.body, true);
	}
	await saves.drain();
	await outbox.pass(EVERY);
	await pause(100);
	const asked = w.server.asked.slice(from).map((a) => JSON.stringify(a));
	const frames = FakeSocket.all.filter((s) => s.url.includes(ids.E) || s.url.includes(ids.N));
	return {
		held,
		diary: [...asked, ...frames.map((s) => s.text())].filter((a) => a.includes(DIARY)),
		secret: asked.filter((a) => a.includes(SECRET)),
		plain: w.blobs.puts.slice(puts).filter((c) => !c.name.endsWith('.enc'))
	};
}

beforeAll(async () => {
	await chunk.docHas('liar-warm');
});

beforeEach(async () => {
	w = await World.start();
	flags.chain = w.chain;
	keys.on = w.chain.on = true;
	notes.self = USER;
	outbox = new Outbox();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const doc of held) doc.release();
	held = [];
	outbox.kill();
	await w.stop();
	notes.self = null;
});

describe('a malicious server that changes one field', () => {
	it('has a lie for each field that the parser of a row takes', () => {
		expect(Object.keys(ROW_LIES).sort()).toEqual([...ROW].sort());
	});

	const cases = [
		...[...ROW].flatMap((field) => ROWS.map((row) => ({ row, field, of: `the row of ${row}` }))),
		...Object.keys(NEIGHBORS_LIES).map((field) => ({
			row: null,
			field,
			of: 'the neighbors answer'
		}))
	];

	it.each(cases)('$field in $of', async ({ row, field }) => {
		const { ids, img } = await corpus();
		await outbox.pass(EVERY);
		expect(w.blobs.puts.filter((c) => c.name === img.name)).toEqual([]);

		if (row) {
			const of = w.server.row(ids[row]) as unknown as WireNote;
			const other = w.server.row(ids[row === 'E' ? 'N' : 'E']) as unknown as WireNote;
			w.server.lies.set(ids[row], { ...of, [field]: ROW_LIES[field]!(of, other) });
		} else w.server.neighbors = { ...w.server.neighbors, [field]: NEIGHBORS_LIES[field]!([LINK]) };
		await reload();
		const out = await act(ids);

		expect(out.diary).toEqual([]);
		// A link press only sends the title when the server hid its note.
		if (out.held) expect(out.secret).toEqual([]);
		else
			for (const a of out.secret)
				expect(JSON.parse(a)).toMatchObject({ path: '/api/notes/discover' });
		if (!PLAIN_BY_DESIGN.has(`${row} ${field}`)) expect(out.plain).toEqual([]);
	});
});
