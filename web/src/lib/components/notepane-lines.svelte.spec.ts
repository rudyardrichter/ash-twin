import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { notes } from '$lib/notes/store.svelte';
import { textSpot } from '$lib/report/spot';

import NotePane from './NotePane.svelte';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false
}));

const BODY = [
	'# Heading',
	'',
	'A paragraph',
	'',
	'- an item',
	'',
	'> A quote',
	'',
	'```',
	'some code',
	'```',
	'',
	'---',
	'',
	'| a | b |',
	'| - | - |',
	'| cell | d |'
].join('\n');

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;

afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	vi.restoreAllMocks();
});

beforeEach(() => {
	prefs.set('vim', 'off');
	notes.all = [
		{
			id: 'lines',
			title: 'Lines',
			body: BODY,
			tags: [],
			created_at: '2026-01-01T12:00:00Z',
			updated_at: '2026-01-01T12:00:00Z'
		}
	];
	app.panes = [{ type: 'note', id: 'lines', cur: 0, closed: [] }];
	app.focus = 0;
	host = document.createElement('div');
	document.body.append(host);
	comp = mount(NotePane, {
		target: host,
		props: { pane: app.panes[0] as NotePaneState, width: 700 }
	});
	flushSync();
});

const lineIn = (selector: string) =>
	textSpot({ node: host.querySelector(`.body ${selector}`)!, offset: 0 })?.noteLine;

it('gives a bug report the source line of each kind of block', () => {
	expect({
		heading: lineIn('h1'),
		paragraph: lineIn('p[data-stop]'),
		item: lineIn('li .ltx'),
		quote: lineIn('blockquote'),
		code: lineIn('pre code'),
		rule: lineIn('hr'),
		table: lineIn('td')
	}).toEqual({ heading: 0, paragraph: 2, item: 4, quote: 6, code: 8, rule: 12, table: 14 });
});

it.each([
	['a paragraph', 'p[data-stop]', 2],
	['a list item', 'li .ltx', 4],
	['a quote', 'blockquote', 6]
])('gives a bug report the source line of %s that is open in an editor', async (_, block, line) => {
	await userEvent.click(host.querySelector(`.body ${block}`)!);
	await vi.waitUntil(() => host.querySelector('.blk .cm-line, .blk.kp'));
	expect(lineIn(host.querySelector('.blk.kp') ? '.blk.kp' : '.blk .cm-line')).toBe(line);
});
