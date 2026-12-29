import { flushSync, mount, unmount } from 'svelte';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as Y from 'yjs';

import { ApiError } from '$lib/api/client';
import Palette from '$lib/components/Palette.svelte';
import { acquireDoc, closeAll, type NoteDoc } from '$lib/notes/docs.svelte';
import * as chunk from '$lib/notes/docs-chunk';
import {
	FakeNotes,
	FakeSocket,
	plainRow,
	serve,
	setUp,
	type FakeChain
} from '$lib/notes/encrypted-testing';
import { PACE, type UserKey } from '$lib/notes/log-transport';
import { forgetMinted, mintedIds, newNoteId } from '$lib/notes/minted';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { NewNote } from '$lib/notes/types';
import { holdUndelivered } from '$lib/notes/undelivered';

import { handleKeydown } from './keys';
import { notice } from './notice.svelte';
import { prefs } from './prefs.svelte';
import { app, type Change, type NotePaneState } from './state.svelte';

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

type Kind = 'encrypted' | 'private';
type Mods = Pick<KeyboardEventInit, 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey'>;
interface Stroke {
	key: string;
	mods: Mods;
}

const PRINTABLE = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
const NAMED = [
	'Enter',
	'Tab',
	'Escape',
	'Backspace',
	'Delete',
	'ArrowUp',
	'ArrowDown',
	'ArrowLeft',
	'ArrowRight',
	'Home',
	'End',
	'PageUp',
	'PageDown',
	'Insert',
	'ContextMenu',
	...Array.from({ length: 12 }, (_, i) => `F${i + 1}`)
];
const KEYS = [...PRINTABLE, ...NAMED];
const MODS: Mods[] = [
	{},
	{ shiftKey: true },
	{ ctrlKey: true },
	{ altKey: true },
	{ metaKey: true },
	{ ctrlKey: true, shiftKey: true },
	{ metaKey: true, shiftKey: true }
];
/** A count runs the command of the key after it, so one digit stands for
    the others. */
const NEXT = KEYS.filter((k) => !/^[013-9]$/.test(k)).map((key) => ({ key, mods: {} }));
/** A key with a modifier reaches the grammar as its bare key or not at all. */
const opens = (seq: Stroke[]) =>
	seq.every((s, i) => Object.keys(s.mods).length === 0 && (i === 0 || !/^\d$/.test(s.key))) &&
	!/^[013-9]$/.test(seq[0]!.key);

/** Long enough that no ciphertext has it by chance. */
const MARK: Record<Kind, string> = { encrypted: 'qzxwvencmark', private: 'qzxwvprvmark' };
const titleOf = (m: string) => `Title ${m}`;
const bodyOf = (m: string) =>
	[
		`intro ${m} para`,
		'',
		`- [ ] todo ${m} item`,
		`- ${m} second`,
		`  - ${m} child`,
		`- see [[Elsewhere ${m}]]`
	].join('\n');
/** The cursor's line: a list item with a child, for promote to act on. */
const LINE = 3;

let server: FakeNotes;
let chain: FakeChain;
let key: UserKey;
let restore = () => {};
let held: NoteDoc[] = [];
let note = '';
let kind: Kind = 'encrypted';
let ran: { label: string; from: number }[] = [];
const changes = new Map<string, Change>();
const privates = new Set<string>();

/** A task, without the clamp that a nested `setTimeout` gets. */
const tick = () =>
	new Promise<void>((done) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => done();
		channel.port2.postMessage(null);
	});

const label = (seq: Stroke[]) =>
	seq
		.map(({ key, mods }) => {
			const named = key === ' ' ? 'Space' : key;
			return `${mods.ctrlKey ? 'Ctrl-' : ''}${mods.altKey ? 'Alt-' : ''}${mods.metaKey ? 'Cmd-' : ''}${mods.shiftKey ? 'Shift-' : ''}${named}`;
		})
		.join(' ');

function press({ key, mods }: Stroke) {
	const el = document.createElement('div');
	el.addEventListener('keydown', handleKeydown);
	el.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true, ...mods }));
}

function docOf(m: string): Y.Doc {
	const ydoc = new Y.Doc();
	ydoc.getText('content').insert(0, bodyOf(m));
	ydoc.getMap('meta').set('title', titleOf(m));
	ydoc.getMap('meta').set('tags', [`t${m}`]);
	return ydoc;
}

/** Writes what an earlier page on the device would have left in IndexedDB,
    so the doc of a note that isn't encrypted is ready without a server. */
async function stored(id: string, from: Y.Doc) {
	const ydoc = new Y.Doc();
	const idb = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await idb.whenSynced;
	Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(from));
	await idb.destroy();
	ydoc.destroy();
}

async function fresh(): Promise<string> {
	const id = newNoteId();
	const m = MARK[kind];
	const head = { title: titleOf(m), tags: [`t${m}`] };
	if (kind === 'encrypted') await server.encrypts(id, key, docOf(m), head);
	else {
		await stored(id, docOf(m));
		server.put(plainRow(id, { ...head, body: bodyOf(m), private: true }));
		privates.add(id);
	}
	notes.all = [];
	await notes.refetch(id);
	const doc = acquireDoc(id);
	held.push(doc);
	await vi.waitFor(() => expect(doc.ready).toBe(true));
	return id;
}

const pane = () => app.panes[0] as NotePaneState;

async function reset() {
	if (app.mode !== 'reader') app.exitEditor(null);
	app.surface = null;
	app.overlay = null;
	app.grammar.clear();
	app.clearHints();
	app.linkIdx = -1;
	app.register = null;
	app.lastChange = null;
	notice.clear();
	const m = MARK[kind];
	const n = notes.byId(note);
	const same = n?.body === bodyOf(m) && n.title === titleOf(m) && n.tags.join() === `t${m}`;
	if (!same) note = await fresh();
	app.panes = [{ type: 'note', id: note, cur: 0, closed: [] }];
	app.focus = 0;
	pane().cur = app.targetsOf(pane()).findIndex((t) => t.line === LINE);
}

function typed(m: string): string {
	const lines = (notes.byId(note)?.body ?? '').split('\n');
	const was = bodyOf(m).split('\n');
	const changed = lines.findIndex((line, i) => line !== was[i]);
	const at = changed < 0 ? Math.min(LINE, lines.length - 1) : changed;
	lines[at] = `${lines[at]}typed ${m}`;
	return lines.join('\n');
}

function type() {
	const m = MARK[kind];
	if (app.mode !== 'reader') app.exitEditor(typed(m));
	const row = app.tagRow;
	if (row?.edit) row.commitInput(`typed${m}`);
	const named = app.panes.find(
		(p): p is NotePaneState => p.type === 'note' && p.given !== undefined
	);
	if (named && chunk.writeTyping(named.id, `renamed ${m}`)) chunk.commitTitle(named.id);
}

/** The empty doc makes the client send its whole doc. */
async function settle() {
	await tick();
	for (const s of FakeSocket.all) if (s.readyState === 0) serve(s, new Y.Doc());
	await tick();
}

function begin(name: string) {
	ran.push({
		label: `${prefs.vim === 'off' ? 'modeless' : 'vim'} ${name}`,
		from: server.asked.length
	});
}

async function run(name: string, act: () => void) {
	await reset();
	begin(name);
	act();
	type();
	if (app.lastChange) changes.set(JSON.stringify(app.lastChange), app.lastChange);
	await settle();
}

async function keys(prefix: Stroke[] = []) {
	const strokes =
		prefix.length === 0 ? KEYS.flatMap((key) => MODS.map((mods) => ({ key, mods }))) : NEXT;
	for (const s of strokes) {
		const seq = [...prefix, s];
		let open = false;
		await run(label(seq), () => {
			for (const k of seq) press(k);
			open = app.grammar.state.at !== 'idle' || (app.surface !== null && seq.length < 2);
		});
		if (open && seq.length < 3 && opens(seq)) await keys(seq);
	}
}

async function repeats() {
	for (const change of changes.values())
		await run(`. after ${JSON.stringify(change)}`, () => {
			app.lastChange = change;
			press({ key: '.', mods: {} });
		});
}

async function lineMenu() {
	const ranges = [
		[LINE, LINE],
		[2, LINE],
		[5, 5]
	] as const;
	for (const [from, to] of ranges)
		for (const register of [null, [`- pasted ${MARK[kind]}`]]) {
			await reset();
			app.register = register;
			app.openLineMenu(pane(), from, to, 0, 0);
			const items = app.lineMenu?.items ?? [];
			for (const [i, item] of items.entries())
				await run(
					`line menu ${from}-${to}${register ? ' with a register' : ''}: ${item.label}`,
					() => {
						app.register = register;
						app.openLineMenu(pane(), from, to, 0, 0);
						app.lineMenu!.activate(i);
					}
				);
		}
}

async function noteMenu() {
	await reset();
	app.toggleNoteMenu();
	const items = app.noteMenu?.items ?? [];
	for (const [i, item] of items.entries())
		await run(`note menu: ${item.label}`, () => {
			app.toggleNoteMenu();
			const menu = app.noteMenu!;
			menu.activate(i);
			if (menu.armed) menu.activate(i);
		});
}

async function palette() {
	const target = document.createElement('div');
	document.body.append(target);
	const mounted = mount(Palette, { target });
	const open = (q: string) => {
		app.overlay = 'palette';
		flushSync();
		const input = target.querySelector('input')!;
		input.value = q;
		input.dispatchEvent(new Event('input', { bubbles: true }));
		flushSync();
		return [...target.querySelectorAll<HTMLButtonElement>('button.pr')];
	};
	try {
		for (const q of ['', titleOf(MARK[kind])]) {
			await reset();
			const rows = open(q).map((b) => b.textContent?.trim() ?? '');
			app.overlay = null;
			flushSync();
			for (const [i, row] of rows.entries())
				await run(`palette "${q}": ${row}`, () => open(q)[i]?.click());
		}
	} finally {
		await unmount(mounted);
		target.remove();
	}
}

async function kept() {
	const m = MARK[kind];
	for (const priv of [true, false])
		for (const status of [404, 403]) {
			const id = newNoteId();
			const was = priv ? 'private' : 'public';
			server.put(
				plainRow(id, { title: `${titleOf(m)} ${status} ${was}`, body: bodyOf(m), private: priv })
			);
			if (priv) privates.add(id);
			await notes.refetch(id);
			begin(`a save of a ${was} note that the server answers with ${status}`);
			const refused = vi.spyOn(notes, 'state').mockRejectedValue(new ApiError(status, 'refused'));
			saves.set(id, bodyOf(m), `${bodyOf(m)}\nkept ${m}`);
			await saves.drain();
			refused.mockRestore();
			await holdUndelivered();
			await settle();
		}
}

async function sweep(k: Kind) {
	kind = k;
	note = '';
	ran = [];
	for (const vim of ['on', 'off'] as const) {
		prefs.set('vim', vim);
		await keys();
		await repeats();
	}
	prefs.set('vim', 'on');
	await lineMenu();
	await noteMenu();
	await palette();
	if (k === 'private') await kept();
	await reset();
	await saves.drain();
	await new Promise((done) => setTimeout(done, 300));
	await settle();
}

const by = (i: number) => ran.findLast((r) => r.from <= i)?.label ?? 'before the sweep';

/** Following a link sends its title, which the person chose to do. */
const followed = (a: { method: string; path: string }) =>
	a.method === 'POST' && a.path === '/api/notes/discover';

function leaks(mark: string): string[] {
	const out = server.asked.flatMap((a, i) =>
		JSON.stringify(a).includes(mark) && !followed(a) ? [`${by(i)}: ${a.method} ${a.path}`] : []
	);
	for (const s of FakeSocket.all) if (s.text().includes(mark)) out.push(`a socket: ${s.url}`);
	return out;
}

const isPrivate = (id: string) => privates.has(id);
const createsPrivate = (url: string) => new URL(url).searchParams.has('private');
const idOf = (url: string) => /\/sync\/([^/?]+)/.exec(url)?.[1] ?? '';

function publicWrites(mark: string): string[] {
	const out = server.asked.flatMap((a, i) => {
		if (!JSON.stringify(a).includes(mark)) return [];
		const changed = /^\/api\/notes\/([^/?]+)$/.exec(a.path)?.[1];
		const create = a.method === 'POST' && a.path === '/api/notes';
		if (create && (a.body as NewNote).private !== true) return [`${by(i)}: a public create`];
		if (a.method === 'PUT' && changed && !isPrivate(changed)) return [`${by(i)}: PUT ${a.path}`];
		return [];
	});
	for (const s of FakeSocket.all) {
		const priv = isPrivate(idOf(s.url)) || createsPrivate(s.url);
		if (s.text().includes(mark) && !priv) out.push(`a socket: ${s.url}`);
	}
	return out;
}

const WAS = { ...PACE };
const VIM = prefs.vim;
let mintedBefore: string[] = [];

beforeAll(async () => {
	await chunk.docHas('sweep-warm');
	Object.assign(PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
	server = new FakeNotes();
	restore = server.install();
	({ chain, key } = await setUp(server));
	flags.chain = chain;
	notes.self = 'u-ada';
	mintedBefore = mintedIds();
	vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
	vi.spyOn(navigator.clipboard, 'write').mockResolvedValue();
	await notes.load();
});

afterAll(async () => {
	vi.restoreAllMocks();
	for (const doc of held) doc.release();
	held = [];
	forgetMinted(mintedIds().filter((id) => !mintedBefore.includes(id)));
	await closeAll();
	notes.all = [];
	restore();
	Object.assign(PACE, WAS);
	prefs.set('vim', VIM);
	notes.self = null;
});

describe('every command of the reader', () => {
	it(
		'does not send text of an encrypted note in plaintext, and does not make text of a private note public',
		{ timeout: 600_000 },
		async () => {
			await sweep('private');
			expect(publicWrites(MARK.private)).toEqual([]);
			const drafts = FakeSocket.all.filter(
				(s) => s.text().includes(MARK.private) && createsPrivate(s.url)
			);
			expect(new Set(drafts.map((s) => idOf(s.url))).size).toBe(4);
			// only the note that isn't encrypted records promote; the encrypted sweep replays it
			expect(changes.has(JSON.stringify({ kind: 'promote' }))).toBe(true);
			await sweep('encrypted');
			expect(leaks(MARK.encrypted)).toEqual([]);
			for (const family of [
				'vim ; n',
				'modeless Cmd-k',
				'line menu',
				'note menu: delete',
				'palette'
			])
				expect(ran.some((r) => r.label.startsWith(family) || r.label.includes(` ${family}`))).toBe(
					true
				);
		}
	);
});
