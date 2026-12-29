// `burst30` runs on fake timers, so the time measured is the work alone.
//
// This file must run in the browser project, or nothing would re-derive.

import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { flushSync, mount } from 'svelte';
import { bench, describe, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import * as syncProtocol from 'y-protocols/sync';
import { messageSync, type WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { color } from '$lib/app/color.svelte';
import { app, type NotePaneState, type QueryPaneState } from '$lib/app/state.svelte';
import { makeCorpus, makeMarkdown } from '$lib/bench/corpus';
import NotePane from '$lib/components/NotePane.svelte';
import QueryPane from '$lib/components/QueryPane.svelte';
import Rail from '$lib/components/Rail.svelte';

import { acquireDoc, flushStore } from './docs-chunk';
import { CONTENT } from './docs.svelte';
import { notes } from './store.svelte';
import type { Note } from './types';
import { swapped } from './word-index-testing';

const made = vi.hoisted(() => ({ providers: [] as WebsocketProvider[] }));

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	class Kept extends m.WebsocketProvider {
		constructor(...args: ConstructorParameters<typeof m.WebsocketProvider>) {
			super(...args);
			made.providers.push(this);
		}
	}
	return { ...m, WebsocketProvider: Kept };
});

const BODY = makeMarkdown(2_000);
// a fresh IndexedDB name per run; a doc from an earlier run has its edits
const id = `bench-peer-${Date.now()}`;

const corpora = [300, 1_000, 10_000].map((n) => {
	const [first, ...rest] = makeCorpus(n);
	return { n, corpus: first ? [{ ...first, id, body: BODY }, ...rest] : rest };
});

{
	const ydoc = new Y.Doc();
	const store = new IndexeddbPersistence(`ashtwin:note:${id}`, ydoc);
	await store.whenSynced;
	ydoc.getText(CONTENT).insert(0, BODY);
	await store.destroy();
	ydoc.destroy();
}

color.heard = true;
color.pins = ['tag:inbox', 'tag:ref', 'garden', 'harbor lantern'];
notes.all = corpora[0]!.corpus;
const query: QueryPaneState = { type: 'query', q: '', cur: 0 };
const note: NotePaneState = { type: 'note', id, cur: 0, closed: [] };
app.panes = [query, note];
app.focus = 1;
const host = document.createElement('div');
host.style.cssText = 'display: flex; width: 1400px; height: 900px';
document.body.append(host);
mount(Rail, { target: host });
mount(QueryPane, { target: host, props: { pane: query } });
mount(NotePane, { target: host, props: { pane: note, width: 700 } });
flushSync();

const handle = acquireDoc(id);
const doc = await handle.whenReady;
function providerOf(ydoc: Y.Doc | null): WebsocketProvider {
	const p = made.providers.find((q) => q.doc === ydoc);
	if (!p) throw new Error('the doc opened no provider');
	return p;
}
const provider = providerOf(doc.content.doc);
provider.disconnect();

const peer = new Y.Doc();
let typed = false;
function peerTypes() {
	Y.applyUpdate(peer, Y.encodeStateAsUpdate(provider.doc, Y.encodeStateVector(peer)));
	const before = Y.encodeStateVector(provider.doc);
	const text = peer.getText(CONTENT);
	if (typed) text.delete(text.length - 1, 1);
	else text.insert(text.length, 'x');
	typed = !typed;
	const frame = encoding.createEncoder();
	encoding.writeVarUint(frame, messageSync);
	syncProtocol.writeUpdate(frame, Y.encodeStateAsUpdate(peer, before));
	const decoder = decoding.createDecoder(encoding.toUint8Array(frame));
	decoding.readVarUint(decoder);
	provider.messageHandlers[messageSync]!(
		encoding.createEncoder(),
		decoder,
		provider,
		true,
		messageSync
	);
}

/** The pins with free text count nothing until the index has this corpus. */
function install(corpus: Note[]) {
	return async () => {
		notes.all = corpus;
		await swapped(notes);
		flushStore(id);
		flushSync();
	};
}

describe('peer', () => {
	for (const { n, corpus } of corpora) {
		bench(
			`flush/${n}`,
			() => {
				peerTypes();
				flushStore(id);
				flushSync();
			},
			{ setup: install(corpus) }
		);

		bench(
			`burst30/${n}`,
			async () => {
				vi.useFakeTimers();
				for (let i = 0; i < 30; i++) {
					peerTypes();
					await vi.advanceTimersByTimeAsync(33);
				}
				await vi.advanceTimersByTimeAsync(100);
				flushSync();
				vi.useRealTimers();
			},
			{ setup: install(corpus), time: 0, iterations: 5, warmupIterations: 1 }
		);
	}
});
