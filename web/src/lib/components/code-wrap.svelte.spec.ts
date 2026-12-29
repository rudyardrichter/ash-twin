import '$lib/styles/tokens.css';
import '$lib/styles/kp.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import Md from '$lib/mobile/Md.svelte';
import { notes } from '$lib/notes/store.svelte';

import NotePane from './NotePane.svelte';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false
}));

const LONG = 'a'.repeat(160);
const BODY = `see \`${LONG}\` here\n\n- item \`${LONG}\` end`;

let host: HTMLElement | null = null;
let comp: ReturnType<typeof mount> | null = null;

afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host?.remove();
	host = null;
	prefs.set('justify', 'kp');
});

function mountPane() {
	host = document.createElement('div');
	document.body.append(host);
	notes.all = [
		{
			id: 'cw',
			title: 'code wrap',
			body: BODY,
			tags: [],
			created_at: '2026-01-01T00:00:00Z',
			updated_at: '2026-01-01T00:00:00Z'
		}
	];
	app.panes = [{ type: 'note', id: 'cw', cur: 0, closed: [] }];
	app.focus = 0;
	const pane = app.panes[0] as NotePaneState;
	comp = mount(NotePane, { target: host, props: { pane, width: 320 } });
	flushSync();
}

function mountPhone() {
	host = document.createElement('div');
	host.style.width = '320px';
	document.body.append(host);
	comp = mount(Md, { target: host, props: { id: 'cw-phone', body: BODY, onlink: () => {} } });
	flushSync();
}

function expectContained() {
	const chips = [...host!.querySelectorAll<HTMLElement>('code')].filter((c) =>
		c.textContent!.startsWith('aaa')
	);
	expect(chips.length).toBe(2);
	for (const chip of chips) {
		const block = chip.closest<HTMLElement>('p, li')!;
		const right = block.getBoundingClientRect().right;
		for (const r of chip.getClientRects()) expect(r.right).toBeLessThanOrEqual(right + 0.5);
	}
}

for (const justify of ['off', 'kp'] as const) {
	describe(`a long code span with justify ${justify}`, () => {
		it('wraps inside the desktop pane', async () => {
			prefs.set('justify', justify);
			mountPane();
			await new Promise((r) => setTimeout(r, 50));
			flushSync();
			expectContained();
		});

		it('wraps inside the phone reader', async () => {
			prefs.set('justify', justify);
			mountPhone();
			await new Promise((r) => setTimeout(r, 50));
			flushSync();
			expectContained();
		});
	});
}
