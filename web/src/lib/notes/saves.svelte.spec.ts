import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { ApiError, Unanswered } from '$lib/api/client';
import { notice } from '$lib/app/notice.svelte';

import { CONTENT } from './docs.svelte';
import { forgetMinted, isMinted, markMinted, newNoteId } from './minted';
import { brokeNotice, keptNotice, Saves, saves, type Live } from './saves';
import { notes } from './store.svelte';
import type { Note } from './types';
import { storedSaves, storedTags, storeSave, storeTags, unsyncedIds } from './unsynced';

const BASE = 'one\ntwo\nthree\nfour\nfive';
const TWO = 'one\nTWO\nthree\nfour\nfive';

class Server {
	doc = new Y.Doc();
	log: Uint8Array[] = [];

	constructor(body: string) {
		this.doc.getText(CONTENT).insert(0, body);
		this.#commit();
	}

	get seq(): number {
		return this.log.length - 1;
	}

	get text(): string {
		return this.doc.getText(CONTENT).toString();
	}

	#commit() {
		this.log.push(Y.encodeStateAsUpdate(this.doc));
	}

	edit(f: (text: Y.Text) => void) {
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(this.doc));
		f(other.getText(CONTENT));
		Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(this.doc)));
		this.#commit();
	}

	apply(updates: Uint8Array[]) {
		for (const u of updates) Y.applyUpdate(this.doc, u);
		this.#commit();
	}
}

const note = (id: string, body: string, seq: number | null, title = id): Note => ({
	id,
	title,
	body,
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z',
	seq
});

function live(server: Server, overrides: Partial<Live> = {}): Live {
	return {
		hold: async () => {},
		release: () => {},
		apply: (_note, updates) => {
			server.apply(updates);
			return 0;
		},
		pull: async () => {},
		settled: () => true,
		whenReady: async (_note, then) => then(),
		writeTags: () => false,
		writeTitle: () => false,
		localState: () => null,
		syncedState: () => null,
		applyLocal: () => false,
		...overrides
	};
}

let server: Server;

const drafts = () => notes.all.filter((n) => n.id !== 'w');

beforeEach(() => {
	// With real timers, a failed send's retry fires during a later test.
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	server = new Server(BASE);
	notes.all = [note('w', BASE, 0, 'Walnut')];
	notes.loaded = true;
	vi.spyOn(notes, 'state').mockImplementation(async (id, seq) => {
		if (id !== 'w') throw new ApiError(404, 'not found');
		return server.log[seq ?? server.seq]!;
	});
});

afterEach(() => {
	vi.useRealTimers();
	notice.clear();
	for (const key of Object.keys(storedSaves())) storeSave(key, null);
	forgetMinted(notes.all.map((n) => n.id).filter(isMinted));
	notes.all = [];
	vi.restoreAllMocks();
});

describe('a body save made while the doc was not ready', () => {
	it('survives a reload, and lists its note as unsynced until it lands', async () => {
		vi.mocked(notes.state).mockRejectedValueOnce(new Error('offline'));
		const first = new Saves(live(server));
		first.set('w', BASE, TWO);
		await first.drain();
		expect(unsyncedIds()).toContain('w');

		const reloaded = new Saves(live(server));
		expect(reloaded.has('w')).toBe(false);
		reloaded.deliver();
		expect(reloaded.has('w')).toBe(true);
		await reloaded.drain();
		expect(server.text).toBe(TWO);
		expect(unsyncedIds()).not.toContain('w');
	});

	it('retries on its own after a failure, saying so once', async () => {
		vi.mocked(notes.state)
			.mockRejectedValueOnce(new Error('offline'))
			.mockRejectedValueOnce(new Error('offline'));
		const flash = vi.spyOn(notice, 'flash');
		const saves = new Saves(live(server));
		saves.set('w', BASE, TWO);
		await saves.drain();
		await vi.advanceTimersByTimeAsync(2_000);
		await saves.drain();
		expect(server.text).toBe(BASE);
		await vi.advanceTimersByTimeAsync(4_000);
		await saves.drain();
		expect(server.text).toBe(TWO);
		expect(flash).toHaveBeenCalledTimes(1);
	});

	it('says nothing while the surface shows offline, then says a failure once it is back', async () => {
		vi.mocked(notes.state)
			.mockRejectedValueOnce(new TypeError('Failed to fetch'))
			.mockRejectedValueOnce(new ApiError(500, 'internal'));
		const flash = vi.spyOn(notice, 'flash');
		let offline = true;
		const saves = new Saves(live(server));
		saves.quietWhile(() => offline);
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(flash).not.toHaveBeenCalled();
		offline = false;
		await vi.advanceTimersByTimeAsync(2_000);
		await saves.drain();
		expect(notice.text).toBe("couldn't save note");
		await vi.advanceTimersByTimeAsync(4_000);
		await saves.drain();
		expect(server.text).toBe(TWO);
		expect(flash).toHaveBeenCalledTimes(1);
	});

	it.each([
		['the network failed', new Unanswered('Failed to fetch')],
		['the proxy found no server', new ApiError(502, 'Bad Gateway')]
	])('says nothing on a surface that shows offline when %s, before it shows', async (_, err) => {
		vi.mocked(notes.state).mockRejectedValue(err);
		const flash = vi.spyOn(notice, 'flash');
		let offline = false;
		const saves = new Saves(live(server));
		saves.quietWhile(() => offline);
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(flash).not.toHaveBeenCalled();
		expect(Object.keys(storedSaves())).toHaveLength(1);
		offline = true;
		await vi.advanceTimersByTimeAsync(2_000);
		await saves.drain();
		expect(flash).not.toHaveBeenCalled();
	});

	it('says an unanswered failure at the retry when the surface still does not show offline', async () => {
		vi.mocked(notes.state).mockRejectedValue(new Unanswered('signal timed out'));
		const flash = vi.spyOn(notice, 'flash');
		const saves = new Saves(live(server));
		saves.quietWhile(() => false);
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(flash).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2_000);
		await saves.drain();
		expect(notice.text).toBe("couldn't save note");
	});

	it('says a failure our server answered on a surface that shows offline, once', async () => {
		vi.mocked(notes.state).mockRejectedValue(new ApiError(500, 'internal'));
		const flash = vi.spyOn(notice, 'flash');
		const saves = new Saves(live(server));
		saves.quietWhile(() => false);
		saves.set('w', BASE, TWO);
		await saves.drain();
		await saves.drain();
		expect(notice.text).toBe("couldn't save note");
		expect(flash).toHaveBeenCalledTimes(1);
	});

	it('says an unanswered failure where nothing shows offline', async () => {
		vi.mocked(notes.state).mockRejectedValueOnce(new Unanswered('Failed to fetch'));
		const saves = new Saves(live(server));
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(notice.text).toBe("couldn't save note");
	});

	it('waits for the corpus before it delivers', () => {
		new Saves(live(server)).set('w', BASE, TWO);
		notes.loaded = false;
		const reloaded = new Saves(live(server));
		reloaded.deliver();
		expect(reloaded.has('w')).toBe(false);
	});

	it('lands as written on a server that has not moved', async () => {
		const saves = new Saves(live(server));
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(server.text).toBe(TWO);
		expect(storedSaves()).toEqual({});
	});

	it('keeps both when someone else changed other lines meanwhile', async () => {
		server.edit((t) => t.insert(t.length, '!'));
		const saves = new Saves(live(server));
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(server.text).toBe('one\nTWO\nthree\nfour\nfive!');
	});

	it('keeps both sides’ characters when both edited one sentence', async () => {
		server = new Server('the quick fox');
		vi.mocked(notes.state).mockImplementation(async (_id, seq) => server.log[seq ?? server.seq]!);
		server.edit((t) => {
			t.delete(4, 5);
			t.insert(4, 'slow');
		});
		const saves = new Saves(live(server));
		saves.set('w', 'the quick fox', 'the fast quick fox, jumping');
		await saves.drain();
		const text = server.text;
		for (const part of ['the ', 'fast ', 'slow', ' fox', ', jumping']) expect(text).toContain(part);
		expect(text).not.toContain('quick');
		expect(text.length).toBe('the fast slow fox, jumping'.length);
	});

	it('lands beside text someone deleted since', async () => {
		server = new Server('a b c');
		vi.mocked(notes.state).mockImplementation(async (_id, seq) => server.log[seq ?? server.seq]!);
		server.edit((t) => t.delete(2, 2));
		// A cold load, the way the server or a client reads a snapshot.
		const cold = new Y.Doc();
		Y.applyUpdate(cold, Y.encodeStateAsUpdate(server.doc));
		server.doc = cold;
		const saves = new Saves(live(server));
		saves.set('w', 'a b c', 'a bX c');
		await saves.drain();
		expect(server.text).toBe('a Xc');
	});

	it('does not write the edit twice when a send is retried after it landed', async () => {
		let applies = 0;
		const saves = new Saves(
			live(server, {
				// The first send applies twice: once, and again after a pull.
				apply: (_note, updates) => {
					server.apply(updates);
					return ++applies > 2 ? 0 : null;
				}
			})
		);
		saves.set('w', BASE, 'one\nnew line\ntwo\nthree\nfour\nfive');
		await saves.drain();
		expect(Object.values(storedSaves())).toHaveLength(1);
		await saves.drain();
		expect(server.text).toBe('one\nnew line\ntwo\nthree\nfour\nfive');
		expect(storedSaves()).toEqual({});
	});

	it('does not write the edit twice when two pages send it', async () => {
		new Saves(live(server, { apply: () => null })).set('w', BASE, 'one\nnew line\ntwo');
		const a = new Saves(live(server));
		const b = new Saves(live(server));
		a.deliver();
		b.deliver();
		await Promise.all([a.drain(), b.drain()]);
		expect(server.text).toBe('one\nnew line\ntwo');
	});

	it('extends its updates with a write made during the send', async () => {
		let release!: () => void;
		let first = true;
		const saves = new Saves(
			live(server, {
				apply: (_note, updates) => {
					server.apply(updates);
					return 0;
				},
				hold: async () => {
					if (first) await new Promise<void>((r) => (release = r));
					first = false;
				}
			})
		);
		saves.set('w', BASE, TWO);
		const sent = saves.drain();
		await vi.waitFor(() => expect(release).toBeDefined());
		saves.set('w', TWO, 'one\nTWO\nTHREE\nfour\nfive');
		release();
		await sent;
		await saves.drain();
		expect(server.text).toBe('one\nTWO\nTHREE\nfour\nfive');
		expect(storedSaves()).toEqual({});
	});

	it.each([
		[
			404,
			'Walnut was deleted before your offline edit arrived. Your edit was saved as a private draft.'
		],
		[403, 'You can no longer edit Walnut. Your offline edit was saved as a private draft.']
	])(
		'keeps the edit as a private draft and says so when the note answers %i',
		async (status, said) => {
			vi.mocked(notes.state).mockRejectedValue(new ApiError(status, 'refused'));
			const saves = new Saves(live(server));
			saves.set('w', BASE, TWO);
			// A refresh has dropped the deleted note by the time the edit is refused.
			notes.all = [];
			await saves.drain();
			expect(drafts().map((n) => n.body)).toEqual([TWO]);
			expect(drafts()[0]).toMatchObject({ titled: false, private: true });
			expect(notice.text).toBe(said);
			expect(notice.parts.find((p) => p.title)?.text).toBe('Walnut');
			expect(keptNotice(status, undefined)).not.toContain('{title}');
			expect(storedSaves()).toEqual({});
		}
	);

	it('is dropped with its note', async () => {
		const apply = vi.fn(() => 0);
		const saves = new Saves(live(server, { apply }));
		saves.set('w', BASE, TWO);
		await notes.discard('w', false);
		await saves.drain();
		expect(storedSaves()).toEqual({});
		expect(apply).not.toHaveBeenCalled();
	});

	it('only writes its own edit when the row’s seq is older than the body it showed', async () => {
		server.edit((t) => t.insert(t.length, '\nsix'));
		const shown = server.text;
		const saves = new Saves(live(server));
		saves.set('w', shown, shown.replace('two', 'TWO'));
		await saves.drain();
		expect(server.text).toBe('one\nTWO\nthree\nfour\nfive\nsix');
	});

	it('only writes its own edit when its base is another page’s unsent body', async () => {
		const a = new Saves(live(server, { apply: () => null }));
		a.set('w', BASE, TWO);
		const b = new Saves(live(server));
		storeSave('elsewhere', {
			note: 'w',
			seq: 0,
			base: TWO,
			updates: [],
			sent: null,
			body: TWO + '\nsix'
		});
		await b.drain();
		b.deliver();
		await b.drain();
		expect(server.text).toBe('one\nTWO\nthree\nfour\nfive\nsix');
	});

	it('builds on the doc as it is now when its seq predates this user’s access', async () => {
		server.edit((t) => t.insert(0, 'zero\n'));
		vi.mocked(notes.state).mockImplementation(async (_id, seq) => {
			if (seq !== null) throw new ApiError(409, 'that version is from before your access');
			return server.log[server.seq]!;
		});
		const saves = new Saves(live(server));
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(server.text).toBe('zero\none\nTWO\nthree\nfour\nfive');
		expect(storedSaves()).toEqual({});
	});

	it('keeps text written since when the row had no seq', async () => {
		notes.all = [{ ...note('w', BASE, null), seq: undefined }];
		server.edit((t) => t.insert(0, 'zero\n'));
		const saves = new Saves(live(server));
		saves.set('w', BASE, TWO);
		await saves.drain();
		expect(server.text).toBe('zero\none\nTWO\nthree\nfour\nfive');
	});

	it('starts from the row’s seq, and from the doc as it is for a row with none', async () => {
		const saves = new Saves(live(server, { apply: () => null }));
		notes.all = [note('w', BASE, 7)];
		saves.set('w', BASE, TWO);
		notes.all = [{ ...note('x', 'x', null), seq: undefined }];
		saves.set('x', 'x', 'y');
		expect(Object.values(storedSaves()).map((s) => [s.note, s.seq])).toEqual([
			['w', 7],
			['x', null]
		]);
	});
});

describe('a save the server has no state for', () => {
	it('is built on its minted note’s doc, and applied there before any socket', async () => {
		const id = newNoteId();
		markMinted(id);
		notes.all = [note(id, '', null)];
		const local = new Y.Doc();
		let load!: () => void;
		const loaded = new Promise<void>((r) => (load = r));
		let synced!: () => void;
		const socket = new Promise<void>((r) => (synced = r));
		let ready = false;
		const saves = new Saves(
			live(server, {
				hold: () => socket,
				localState: () => (ready ? Y.encodeStateAsUpdate(local) : null),
				whenReady: async (_note, then) => {
					await loaded;
					ready = true;
					then();
				},
				applyLocal: (_note, updates) => {
					for (const u of updates) Y.applyUpdate(local, u);
					synced();
					return true;
				},
				apply: () => 0
			})
		);
		saves.set(id, '', 'typed');
		const sent = saves.drain();
		load();
		await sent;
		expect(local.getText(CONTENT).toString()).toBe('typed');
		expect(notes.state).not.toHaveBeenCalledWith(id, expect.anything());
		expect(storedSaves()).toEqual({});
	});

	it('is kept as a private draft when an update of it does not decode, and the save goes', async () => {
		storeSave('bad', { note: 'w', seq: 0, base: BASE, updates: ['%%%'], sent: null, body: TWO });
		const release = vi.fn();
		const saves = new Saves(live(server, { release }));
		saves.deliver();
		await saves.drain();
		expect(drafts().map((n) => n.body)).toEqual([TWO]);
		expect(drafts()[0]!.private).toBe(true);
		expect(storedSaves()).toEqual({});
		expect(saves.has('w')).toBe(false);
		expect(release).toHaveBeenCalledWith('w');
		expect(server.text).toBe(BASE);
		expect(notice.text).toBe(
			'Your offline edit to Walnut could not be applied. It was saved as a private draft.'
		);
		expect(brokeNotice(undefined)).not.toContain('{title}');
	});
});

describe('a save another page stored', () => {
	it('is sent from this page once that page’s write reaches it', () => {
		const deliver = vi.spyOn(saves, 'deliver').mockImplementation(() => {});
		window.dispatchEvent(new StorageEvent('storage', { key: 'elsewhere' }));
		expect(deliver).not.toHaveBeenCalled();
		window.dispatchEvent(new StorageEvent('storage', { key: null }));
		expect(deliver).toHaveBeenCalled();
	});
});

describe('a tag write made while the doc was not ready', () => {
	const listing = (body = BASE) =>
		vi
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async (input) =>
				String(input) === '/api/notes'
					? Response.json({ notes: [note('w', body, 0, 'Walnut')], cursor: 1 })
					: new Response(null, { status: 503 })
			);
	const offline = () =>
		vi.spyOn(notes, 'update').mockRejectedValue(new Unanswered('Failed to fetch'));

	afterEach(() => {
		for (const id of Object.keys(storedTags())) storeTags(id, null);
	});

	it('stays through a corpus fetch while the server is unreachable', async () => {
		offline();
		listing(TWO);
		const saves = new Saves(live(server));
		saves.setTags('w', ['moss']);
		await saves.drain();
		expect(unsyncedIds()).toContain('w');
		await notes.refresh();
		expect(notes.byId('w')!.tags).toEqual(['moss']);
		expect(notes.byId('w')!.body).toBe(TWO);
	});

	it('sends a list written during a refused send instead of dropping it', async () => {
		notes.all = [{ ...note('w', BASE, 0, 'Walnut'), tags: ['fern'] }];
		let refuse!: (err: unknown) => void;
		const update = vi
			.spyOn(notes, 'update')
			.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
			.mockResolvedValue(note('w', BASE, 1));
		const saves = new Saves(live(server));
		saves.setTags('w', ['bad']);
		await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
		saves.setTags('w', ['moss']);
		refuse(new ApiError(422, 'bad tag'));
		await saves.drain();
		expect(update).toHaveBeenLastCalledWith('w', { tags: ['moss'] });
		expect(notes.byId('w')!.tags).toEqual(['moss']);
		expect(storedTags()).toEqual({});
	});

	it('survives a reload, and is sent once the corpus loads', async () => {
		offline();
		new Saves(live(server)).setTags('w', ['moss']);
		notes.all = [note('w', BASE, 0, 'Walnut')];
		listing();
		await notes.load();
		expect(notes.byId('w')!.tags).toEqual(['moss']);

		const update = vi.mocked(notes.update).mockResolvedValue(note('w', BASE, 1));
		const reloaded = new Saves(live(server));
		reloaded.deliver();
		await reloaded.drain();
		expect(update).toHaveBeenLastCalledWith('w', { tags: ['moss'] });
		expect(storedTags()).toEqual({});
		expect(reloaded.holds('w')).toBe(false);
	});

	it('retries on its own after a failure, saying so once', async () => {
		const update = offline();
		const flash = vi.spyOn(notice, 'flash');
		const saves = new Saves(live(server));
		saves.setTags('w', ['moss']);
		await saves.drain();
		update.mockResolvedValue(note('w', BASE, 1));
		await vi.advanceTimersByTimeAsync(2_000);
		await saves.drain();
		expect(storedTags()).toEqual({});
		expect(flash).toHaveBeenCalledTimes(1);
		expect(notes.byId('w')!.tags).toEqual(['moss']);
	});

	it('says nothing while the surface shows offline', async () => {
		offline();
		const flash = vi.spyOn(notice, 'flash');
		const saves = new Saves(live(server));
		saves.quietWhile(() => true);
		saves.setTags('w', ['moss']);
		await saves.drain();
		expect(flash).not.toHaveBeenCalled();
		expect(storedTags().w?.tags).toEqual(['moss']);
	});

	it('says a refusal while the surface shows offline', async () => {
		vi.spyOn(notes, 'update').mockRejectedValue(new ApiError(422, 'bad tag'));
		const saves = new Saves(live(server));
		saves.quietWhile(() => true);
		saves.setTags('w', ['moss']);
		await saves.drain();
		expect(notice.text).toBe("couldn't save tags");
	});

	it('puts the old tags back when the server refuses them, and says why', async () => {
		notes.all = [{ ...note('w', BASE, 0, 'Walnut'), tags: ['fern'] }];
		vi.spyOn(notes, 'update').mockRejectedValue(new ApiError(403, 'forbidden'));
		const saves = new Saves(live(server));
		saves.setTags('w', ['moss']);
		expect(notes.byId('w')!.tags).toEqual(['moss']);
		await saves.drain();
		expect(notes.byId('w')!.tags).toEqual(['fern']);
		expect(storedTags()).toEqual({});
		expect(notice.text).toBe('You can no longer edit Walnut. Your tag change was not saved.');
	});

	it('writes a note this device made into its doc once the doc loads, never PUT', async () => {
		const id = newNoteId();
		markMinted(id);
		notes.all = [note(id, '', null)];
		const update = vi.spyOn(notes, 'update').mockRejectedValue(new ApiError(404, 'not found'));
		const flash = vi.spyOn(notice, 'flash');
		let load!: () => void;
		const loaded = new Promise<void>((r) => (load = r));
		const doc: string[][] = [];
		let ready = false;
		const saves = new Saves(
			live(server, {
				whenReady: async (_note, then) => {
					await loaded;
					ready = true;
					then();
				},
				writeTags: (_note, tags) => ready && doc.push(tags) > 0
			})
		);
		saves.setTags(id, ['moss']);
		expect(storedTags()[id]?.tags).toEqual(['moss']);
		// A refresh while the doc loads finds it empty.
		forgetMinted([id]);
		load();
		await saves.drain();
		expect(update).not.toHaveBeenCalled();
		expect(flash).not.toHaveBeenCalled();
		expect(doc).toEqual([['moss']]);
		expect(storedTags()).toEqual({});
		expect(notes.byId(id)!.tags).toEqual(['moss']);
		expect(isMinted(id)).toBe(true);
	});

	it.each([
		['its list was delivered', (id: string) => storeTags(id, null)],
		['it was deleted', () => (notes.all = [])]
	])('writes nothing into the doc when %s while the doc loaded', async (_, gone) => {
		const id = newNoteId();
		markMinted(id);
		notes.all = [note(id, '', null)];
		const update = vi.spyOn(notes, 'update').mockRejectedValue(new ApiError(404, 'not found'));
		let load!: () => void;
		const loaded = new Promise<void>((r) => (load = r));
		const writeTags = vi.fn<Live['writeTags']>(() => false);
		const saves = new Saves(
			live(server, {
				whenReady: async (_note, then) => {
					await loaded;
					then();
				},
				writeTags
			})
		);
		saves.setTags(id, ['moss']);
		gone(id);
		writeTags.mockClear().mockReturnValue(true);
		load();
		await saves.drain();
		expect(writeTags).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
		expect(storedTags()).toEqual({});
	});
});
