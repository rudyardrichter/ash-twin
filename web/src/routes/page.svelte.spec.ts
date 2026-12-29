import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notice } from '$lib/app/notice.svelte';
import { app, type QueryPaneState } from '$lib/app/state.svelte';
import { forgetMinted, markMinted } from '$lib/notes/minted';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Delta, Note } from '$lib/notes/types';
import { holdUndelivered } from '$lib/notes/undelivered';
import { swapped } from '$lib/notes/word-index-testing';

import Page from './+page.svelte';

vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	replaceState: (url: string) => history.replaceState(history.state, '', url)
}));
vi.mock('$lib/app/editor-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/app/editor-chunk')>()),
	warmEditor: () => {}
}));
vi.mock('$lib/notes/undelivered', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/undelivered')>()),
	holdUndelivered: vi.fn(async () => {}),
	holdUnsynced: () => () => {}
}));
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	warmDocs: () => {}
}));

const NOTE: Note = {
	id: 'n1',
	title: 'Tidepools',
	body: 'anemones',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

const adopt = (id: string) => notes.insertLocal({ ...NOTE, id });

const home = location.href;
const address = (path: string) => vi.waitFor(() => expect(location.pathname).toBe(path));
let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;

async function visit(path: string) {
	history.replaceState(history.state, '', path);
	comp = mount(Page, { target: host });
	await vi.waitFor(() => expect(app.restored).toBe(true));
	await tick();
	flushSync();
}

beforeEach(() => {
	localStorage.removeItem('ashtwin-view');
	sessionStorage.removeItem('ashtwin-view');
	app.restored = false;
	vi.spyOn(notes, 'load').mockImplementation(async () => {
		notes.all = [{ ...NOTE }];
		notes.loaded = true;
	});
	host = document.createElement('div');
	document.body.append(host);
});

afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	notice.clear();
	notes.error = null;
	notes.cached = false;
	forgetMinted(['m1']);
	history.replaceState(history.state, '', home);
	vi.restoreAllMocks();
});

describe('a permalink', () => {
	it('opens its page beside the restored view and keeps its address', async () => {
		await visit('/n/n1');
		expect(app.focused()).toMatchObject({ type: 'note', id: 'n1' });
		await new Promise((r) => setTimeout(r, 300));
		expect(location.pathname).toBe('/n/n1');
	});

	it('on a reload keeps the focus on the copy it restored', async () => {
		const pane = { type: 'note', id: 'n1', cur: 0, closed: [] };
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes: [pane, pane], focus: 1, ws: 0 }));
		await visit('/n/n1');
		expect(app.panes).toHaveLength(2);
		expect(app.focus).toBe(1);
	});

	it('to a page the viewer cannot see opens nothing and says so', async () => {
		await visit('/n/elsewhere');
		expect(app.panes.some((p) => p.type === 'note')).toBe(false);
		expect(notice.text).toBe('note not found');
		await address('/');
	});

	it('opens a note this device has yet to deliver', async () => {
		markMinted('m1');
		vi.mocked(holdUndelivered).mockImplementationOnce(async () => {
			await new Promise((r) => setTimeout(r, 50));
			adopt('m1');
		});
		await visit('/n/m1');
		expect(app.focused()).toMatchObject({ type: 'note', id: 'm1' });
		expect(notice.text).toBeNull();
	});

	it('to a new note nobody wrote in opens nothing and says nothing', async () => {
		markMinted('m1');
		vi.mocked(holdUndelivered).mockImplementationOnce(async () => forgetMinted(['m1']));
		await visit('/n/m1');
		expect(app.panes.some((p) => p.type === 'note' && p.id === 'm1')).toBe(false);
		expect(notice.text).toBeNull();
	});
});

describe('a reload', () => {
	it('restores the pane of a note this device has yet to deliver', async () => {
		markMinted('m1');
		const pane = { type: 'note', id: 'm1', cur: 0, closed: [] };
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes: [pane], focus: 0, ws: 0 }));
		vi.mocked(holdUndelivered).mockImplementationOnce(async () => {
			await new Promise((r) => setTimeout(r, 50));
			adopt('m1');
		});
		await visit('/');
		expect(app.panes).toMatchObject([pane]);
	});

	it('stops waiting on a doc that never loads', async () => {
		vi.mocked(holdUndelivered).mockImplementationOnce(() => new Promise(() => {}));
		await visit('/n/n1');
		expect(app.focused()).toMatchObject({ type: 'note', id: 'n1' });
	});
});

describe('an offline reload', () => {
	it('brings back a restored pane the offline copy lacks once a fetched corpus has it', async () => {
		const panes = [
			{ type: 'note', id: 'n2', cur: 0, closed: [] },
			{ type: 'note', id: 'n1', cur: 0, closed: [] }
		];
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes, focus: 1, ws: 0 }));
		vi.mocked(notes.load).mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.cached = true;
			notes.loaded = true;
		});
		await visit('/n/n1');
		expect(app.panes).toMatchObject([panes[1]]);
		vi.spyOn(notes, 'refresh').mockImplementation(async () => {
			notes.all = [{ ...NOTE }, { ...NOTE, id: 'n2', title: 'Kelp' }];
			notes.cached = false;
		});
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(() => expect(app.panes).toMatchObject(panes));
		expect(app.focused()).toMatchObject({ id: 'n1' });
	});

	it('puts a focused held pane back in its place, not beside the focus as a link', async () => {
		const panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'query', q: 'tag:x', cur: 0 },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes, focus: 2, ws: 0 }));
		vi.mocked(notes.load).mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.cached = true;
			notes.loaded = true;
		});
		await visit('/n/n2');
		app.focusPane(app.panes[0]!);
		vi.spyOn(notes, 'refresh').mockImplementation(async () => {
			notes.all = [{ ...NOTE }, { ...NOTE, id: 'n2', title: 'Kelp' }];
			notes.cached = false;
		});
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(() => expect(app.panes).toMatchObject(panes));
		await tick();
		expect(app.panes).toHaveLength(3);
		// one pane wide, the link's note slides over, as a new pane's would
		expect(app.focus).toBe(2);
	});

	it('gives a held pane its focus back while the focus stays where the restore left it', async () => {
		const panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes, focus: 1, ws: 0 }));
		vi.mocked(notes.load).mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.cached = true;
			notes.loaded = true;
		});
		await visit('/n/n2');
		expect(app.layout.k).toBe(1);
		vi.spyOn(notes, 'refresh').mockImplementation(async () => {
			notes.all = [{ ...NOTE }, { ...NOTE, id: 'n2', title: 'Kelp' }];
			notes.cached = false;
		});
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(() => expect(app.focused()).toMatchObject({ type: 'note', id: 'n2' }));
		expect(app.panes).toMatchObject(panes);
		await address('/n/n2');
	});

	it('puts a held pane back when its row arrives from a lookup, not as a link beside the focus', async () => {
		const panes = [
			{ type: 'note', id: 'n1', cur: 0, closed: [] },
			{ type: 'note', id: 'n2', cur: 0, closed: [] }
		];
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes, focus: 1, ws: 0 }));
		vi.mocked(notes.load).mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.cached = true;
			notes.loaded = true;
		});
		await visit('/n/n2');
		// still the offline copy
		notes.insertLocal({ ...NOTE, id: 'n2', title: 'Kelp' });
		await vi.waitFor(() => expect(app.focused()).toMatchObject({ type: 'note', id: 'n2' }));
		expect(app.panes).toMatchObject(panes);
		flushSync();
		const saved = JSON.parse(localStorage.getItem('ashtwin-view')!) as { panes: { id: string }[] };
		expect(saved.panes.map((p) => p.id)).toEqual(['n1', 'n2']);
		await address('/n/n2');
	});
});

describe('a link to a held pane that was not the saved focus', () => {
	const panes = [
		{ type: 'note', id: 'n2', cur: 0, closed: [] },
		{ type: 'note', id: 'n1', cur: 0, closed: [] }
	];
	beforeEach(() => {
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes, focus: 1, ws: 0 }));
		vi.mocked(notes.load).mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.cached = true;
			notes.loaded = true;
		});
	});

	it('takes the focus in a one-pane window once its row arrives', async () => {
		await visit('/n/n2');
		expect(app.layout.k).toBe(1);
		notes.insertLocal({ ...NOTE, id: 'n2', title: 'Kelp' });
		await vi.waitFor(() => expect(app.focused()).toMatchObject({ type: 'note', id: 'n2' }));
		expect(app.panes).toMatchObject(panes);
		await address('/n/n2');
	});

	it('comes into view in a wide window that cannot hold it beside the focus', async () => {
		const wide = [
			panes[0],
			{ type: 'query', q: 'tag:a', cur: 0 },
			{ type: 'query', q: 'tag:b', cur: 0 },
			{ type: 'query', q: 'tag:c', cur: 0 },
			panes[1]
		];
		localStorage.setItem('ashtwin-view', JSON.stringify({ panes: wide, focus: 4, ws: 0 }));
		const was = app.viewport;
		app.setViewport(1440, 900);
		try {
			await visit('/n/n2');
			expect(app.layout.k).toBeLessThan(5);
			notes.insertLocal({ ...NOTE, id: 'n2', title: 'Kelp' });
			await vi.waitFor(() => expect(app.panes).toMatchObject(wide));
			flushSync();
			// n2, at index 0, is in the window
			expect(app.ws).toBe(0);
			await address('/n/n2');
		} finally {
			app.setViewport(was.w, was.h);
		}
	});
});

describe('a link the offline copy lacks', () => {
	const unavailable = () => host.textContent!.includes('not available offline');
	const shows = (id: string) => app.panes.some((p) => p.type === 'note' && p.id === id);
	const fetched = (all: Note[]) =>
		vi.spyOn(notes, 'refresh').mockImplementation(async () => {
			notes.all = all;
			notes.cached = false;
		});

	beforeEach(() => {
		vi.mocked(notes.load).mockImplementation(async () => {
			notes.all = [{ ...NOTE }];
			notes.cached = true;
			notes.loaded = true;
		});
	});

	// the test browser's window is one pane wide; a wide one keeps the focus
	it('says so, then opens beside the focus once a fetched corpus has it', async () => {
		await visit('/n/n2');
		const was = app.viewport;
		app.setViewport(1440, 900);
		try {
			expect(unavailable()).toBe(true);
			expect(notice.text).toBeNull();
			const focused = app.focused();
			fetched([{ ...NOTE }, { ...NOTE, id: 'n2', title: 'Kelp' }]);
			window.dispatchEvent(new Event('online'));
			await vi.waitFor(() => expect(shows('n2')).toBe(true));
			expect(app.focused()).toBe(focused);
			flushSync();
			expect(unavailable()).toBe(false);
		} finally {
			app.setViewport(was.w, was.h);
		}
	});

	it('slides over to it in a one-pane window', async () => {
		await visit('/n/n2');
		expect(app.layout.k).toBe(1);
		fetched([{ ...NOTE }, { ...NOTE, id: 'n2', title: 'Kelp' }]);
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(() => expect(app.focused()).toMatchObject({ type: 'note', id: 'n2' }));
	});

	it('says note not found once a fetched corpus lacks it', async () => {
		await visit('/n/n2');
		fetched([{ ...NOTE }]);
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(() => expect(notice.text).toBe('note not found'));
		flushSync();
		expect(unavailable()).toBe(false);
	});

	it('keeps waiting while the corpus is still the offline copy', async () => {
		await visit('/n/n2');
		const refresh = vi.spyOn(notes, 'refresh').mockImplementation(async () => {});
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
		await tick();
		flushSync();
		expect(unavailable()).toBe(true);
		expect(notice.text).toBeNull();
	});

	it('opens at once when the offline copy has it', async () => {
		await visit('/n/n1');
		expect(app.focused()).toMatchObject({ type: 'note', id: 'n1' });
		expect(unavailable()).toBe(false);
	});

	it('keeps its address while it waits, so a reload asks again', async () => {
		await visit('/n/n2');
		await new Promise((r) => setTimeout(r, 300));
		expect(location.pathname).toBe('/n/n2');
	});

	it('settles on a corpus another caller fetched', async () => {
		await visit('/n/n2');
		notes.all = [{ ...NOTE }, { ...NOTE, id: 'n2', title: 'Kelp' }];
		notes.cached = false;
		flushSync();
		expect(shows('n2')).toBe(true);
		expect(unavailable()).toBe(false);
	});
});

describe('coming back online', () => {
	it('fetches nothing when the corpus came from the server', async () => {
		const refresh = vi.spyOn(notes, 'refresh');
		await visit('/');
		window.dispatchEvent(new Event('online'));
		expect(refresh).not.toHaveBeenCalled();
	});
});

describe('a corpus fetch', () => {
	it('keeps a body the server has not taken', async () => {
		await visit('/n/n1');
		notes.all = [{ ...NOTE, body: 'anemones, unsent' }];
		vi.spyOn(saves, 'holds').mockImplementation((id) => id === 'n1');
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
			String(input) === '/api/notes'
				? Response.json({ notes: [NOTE], cursor: 1 })
				: new Response(null, { status: 503 })
		);
		const refresh = vi.spyOn(notes, 'refresh');
		document.dispatchEvent(new Event('visibilitychange'));
		await refresh.mock.results[0]!.value;
		expect(notes.byId('n1')!.body).toBe('anemones, unsent');
	});
});

describe('the address bar', () => {
	it('follows the focused pane', async () => {
		await visit('/n/n1');
		app.setFocus(app.panes.findIndex((p) => p.type === 'query'));
		flushSync();
		await address('/');
		app.openNote('n1');
		flushSync();
		await address('/n/n1');
	});
});

describe('a failed load', () => {
	it('shows an empty pane with the plain message, the detail apart from it', async () => {
		vi.mocked(notes.load).mockImplementationOnce(async () => {
			notes.loaded = false;
			notes.error = '502 Bad Gateway';
		});
		comp = mount(Page, { target: host });
		const alert = await vi.waitFor(() => {
			const a = host.querySelector('.blank-pane [role="alert"]');
			expect(a).not.toBeNull();
			return a!;
		});
		expect(host.querySelector('.blank-pane .bar')).not.toBeNull();
		expect(alert.querySelector('p')?.textContent).toBe("couldn't load your notes");
		expect(alert.querySelector('code')?.textContent).toBe('502 Bad Gateway');
	});
});

describe('a free-text pane under the corpus feed', () => {
	const MADE: Note = {
		...NOTE,
		id: 'n2',
		title: 'Kelp',
		body: 'anemones in the kelp',
		updated_at: '2026-02-01T00:00:00Z'
	};
	const ids = (p: QueryPaneState) => app.hitsOf(p).map((h) => h.id);
	let ring: (cursor: number) => void;
	let since: Delta;
	let pulled: Delta[];

	beforeEach(() => {
		pulled = [];
		vi.stubGlobal(
			'WebSocket',
			class {
				onmessage: ((e: { data: string }) => void) | null = null;
				constructor() {
					ring = (cursor) => this.onmessage?.({ data: String(cursor) });
				}
				close() {}
			}
		);
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url === '/api/notes') return Response.json({ notes: [NOTE], cursor: 4 });
			if (url.startsWith('/api/notes?since=')) {
				pulled.push(since);
				return Response.json(since);
			}
			return new Response(null, { status: 503 });
		});
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		// a later mount would request these again
		app.panes = [];
	});

	async function searching(q: string) {
		await visit('/');
		await notes.refresh();
		await swapped(notes);
		flushSync();
		app.openQuery(q);
		return app.focused() as QueryPaneState;
	}

	it('shows a note made elsewhere, with its cursor on the same stop and no request', async () => {
		const pane = await searching('anemones');
		expect(ids(pane)).toEqual(['n1']);
		expect(pane.cur).toBe(1);

		// a title with the word is before a body with it, so the new note is the first row
		since = { notes: [{ ...MADE, title: 'Anemones' }], tombstones: [], cursor: 5 };
		ring(5);

		await vi.waitFor(() => expect(ids(pane)).toEqual(['n2', 'n1']));
		expect(app.queryCur(pane)).toBe(1);
		const asked = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
		expect(asked.filter((url) => url.includes('search'))).toEqual([]);
	});

	it('drops a note deleted elsewhere', async () => {
		const pane = await searching('anemones');
		since = { notes: [], tombstones: ['n1'], cursor: 5 };
		ring(5);
		await vi.waitFor(() => expect(pulled).toHaveLength(1));
		await vi.waitFor(() => expect(ids(pane)).toEqual([]));
		expect(app.queryCur(pane)).toBe(0);
	});
});

describe('the retry button', () => {
	it('starts one load however often it is pressed', async () => {
		vi.mocked(notes.load).mockImplementationOnce(async () => {
			notes.loaded = false;
			notes.error = 'offline';
		});
		comp = mount(Page, { target: host });
		const retry = await vi.waitFor(() => {
			const b = host.querySelector<HTMLButtonElement>('[role="alert"] button');
			expect(b).not.toBeNull();
			return b!;
		});
		retry.click();
		retry.click();
		await vi.waitFor(() => expect(app.restored).toBe(true));
		expect(notes.load).toHaveBeenCalledTimes(2);
	});
});
