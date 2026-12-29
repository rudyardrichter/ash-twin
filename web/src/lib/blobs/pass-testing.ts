import * as Y from 'yjs';

import { keys } from '$lib/keys/state.svelte';
import { closeAll } from '$lib/notes/docs.svelte';
import {
	FakeNotes,
	FakeSocket,
	plainRow,
	serve,
	setUp,
	type FakeChain
} from '$lib/notes/encrypted-testing';
import { unlist } from '$lib/notes/listed';
import { logDoc } from '$lib/notes/log-testing';
import { PACE as LOG_PACE, type UserKey } from '$lib/notes/log-transport';
import { forgetMinted, newNoteId } from '$lib/notes/minted';
import { notes } from '$lib/notes/store.svelte';
import type { WireNote } from '$lib/api/client';
import { forgetSaves, forgetUnsynced } from '$lib/notes/unsynced';

import { FakeBlobs, wipeImages } from './blob-testing';
import { readFields, type Field } from './fields';
import { PACE, type Scope } from './pass';

export const EVERY: Scope = { all: true, notes: new Set(), items: new Set() };

const WAS = { pass: { ...PACE }, log: { ...LOG_PACE } };

export class World {
	readonly server = new FakeNotes();
	readonly blobs = new FakeBlobs();
	/** The doc of each note that the server reads, as the server has it. */
	readonly docs = new Map<string, Y.Doc>();
	chain!: FakeChain;
	key!: UserKey;
	/** Browser test files share `localStorage`, so `stop` only forgets these
	    ids. */
	#ids: string[] = [];
	#restore: (() => void)[] = [];
	#answering: ReturnType<typeof setInterval> | null = null;

	static async start(): Promise<World> {
		const w = new World();
		Object.assign(PACE, { quiet: 1_500, poll: 5 });
		Object.assign(LOG_PACE, { push: 5, snapshot: 30, backoff: [15], leave: 30, quiet: 20 });
		FakeSocket.all = [];
		w.#restore.push(w.server.install());
		w.#restore.push(w.blobs.install());
		({ chain: w.chain, key: w.key } = await setUp(w.server));
		w.blobs.newest = w.key.id;
		await wipeImages();
		w.#answering = setInterval(() => w.answer(), 5);
		return w;
	}

	id(): string {
		const id = newNoteId();
		this.#ids.push(id);
		return id;
	}

	answer(): void {
		for (const [id, doc] of this.docs) {
			const socket = FakeSocket.of(id);
			if (socket?.readyState === socket?.CONNECTING && socket) serve(socket, doc);
		}
	}

	plain(id: string, body: string, over: Partial<WireNote> = {}): Y.Doc {
		const doc = this.docs.get(id) ?? new Y.Doc();
		const text = doc.getText('content');
		text.delete(0, text.length);
		text.insert(0, body);
		this.docs.set(id, doc);
		this.server.put(plainRow(id, { body, ...over }));
		return doc;
	}

	async fields(id: string): Promise<Field[]> {
		const doc = await logDoc(this.server.log, this.chain, id);
		const entries = [...doc.getMap('meta')].flatMap(([name, value]) =>
			name.startsWith('image:') ? [[name.slice('image:'.length), value] as const] : []
		);
		return (await readFields(id, entries)).fields;
	}

	async stop(): Promise<void> {
		if (this.#answering !== null) clearInterval(this.#answering);
		await closeAll();
		notes.all = [];
		for (const restore of this.#restore.reverse()) restore();
		for (const id of this.#ids) {
			unlist(id);
			forgetUnsynced(id);
			forgetSaves(id);
		}
		forgetMinted(this.#ids);
		keys.on = false;
		Object.assign(PACE, WAS.pass);
		Object.assign(LOG_PACE, WAS.log);
	}
}
