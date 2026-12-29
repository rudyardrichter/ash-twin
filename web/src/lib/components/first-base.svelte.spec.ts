import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { color } from '$lib/app/color.svelte';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type QueryPaneState } from '$lib/app/state.svelte';
import { search } from '$lib/mobile/search.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import type { Base, Build, Indexed, WordIndexOptions } from '$lib/notes/word-index';

import PinnedSheet from '$lib/mobile/PinnedSheet.svelte';

import List from '../../routes/m/notes/+page.svelte';
import QueryPane from './QueryPane.svelte';
import Rail from './Rail.svelte';

/** The builds the app's store has started. */
const held = vi.hoisted(() => [] as (() => void)[]);

vi.mock('$lib/notes/word-index', async (original) => {
	const real = await original<typeof import('$lib/notes/word-index')>();
	class Held<N extends Indexed> extends real.WordIndex<N> {
		constructor(opts: WordIndexOptions = {}) {
			const build: Build = (all) =>
				new Promise<Base>((r) => held.push(() => r(real.buildWordIndex(all))));
			super({ ...opts, build });
		}
	}
	return { ...real, WordIndex: Held };
});
vi.mock('$app/state', () => ({ page: { url: new URL('http://phone/m/notes'), state: {} } }));

const note = (id: string, title: string, body: string): Note => ({
	id,
	title,
	body,
	tags: ['sea'],
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-01-01T00:00:00.000Z'
});

const mounted: Record<string, unknown>[] = [];
const hosts: HTMLElement[] = [];

function show<P extends Record<string, unknown>>(
	component: Parameters<typeof mount<P, Record<string, never>>>[0],
	props: P
): HTMLElement {
	const host = document.createElement('div');
	document.body.append(host);
	hosts.push(host);
	mounted.push(mount(component, { target: host, props }));
	return host;
}

afterEach(() => {
	for (const m of mounted.splice(0)) void unmount(m);
	for (const h of hosts.splice(0)) h.remove();
	app.panes = [];
	color.pins = [];
	search.hide();
	prefs.set('nav', 'rail');
});

describe('free text before the first base', () => {
	it("doesn't show an answer in any view, and every view fills when the base arrives", async () => {
		notes.all = [note('a', 'Garden', 'moss and kelp'), note('b', 'Tide', 'kelp forest')];
		notes.loaded = true;
		expect(held).toHaveLength(1);
		color.heard = true;
		color.pins = ['kelp', 'tag:sea kelp', 'tag:sea'];
		app.openQuery('kelp');
		const pane = app.panes[0] as QueryPaneState;
		search.query('kelp');

		const query = show(QueryPane, { pane });
		const rail = show(Rail, {});
		const sheet = show(PinnedSheet, { open: true });
		const list = show(List, {});
		flushSync();

		const pins = () =>
			[...rail.querySelectorAll('#nav button')]
				.map((b) => [b.getAttribute('aria-label'), b.getAttribute('data-tip')])
				.filter(([label]) => label!.includes('kelp') || label!.startsWith('tag:sea'));
		const counts = () =>
			[...rail.querySelectorAll('#nav .pins button')].map(
				(b) => b.querySelector('.count')?.textContent
			);
		const sheetCounts = () =>
			[...sheet.querySelectorAll('.pinned button')].map((b) => [
				b.querySelector('.q')!.textContent,
				b.querySelector('.count')?.textContent
			]);

		expect(query.querySelector('.count')).toBeNull();
		expect(query.querySelector('.row')).toBeNull();
		expect(query.querySelector('.empty')).toBeNull();
		expect(pane.cur).toBe(0);
		expect(pins()).toEqual([
			['kelp', 'kelp'],
			['tag:sea kelp', 'tag:sea kelp'],
			['tag:sea, 2 notes', 'tag:sea · 2']
		]);
		prefs.set('nav', 'strip');
		flushSync();
		expect(pins().map(([label]) => label)).toEqual(['kelp', 'tag:sea kelp', 'tag:sea, 2 notes']);
		expect(counts()).toEqual([undefined, undefined, '2']);
		expect(sheetCounts()).toEqual([
			['kelp', undefined],
			['tag:sea kelp', undefined],
			['tag:sea', '2']
		]);
		expect(list.querySelector('li a')).toBeNull();
		expect(list.querySelector('li.empty')).toBeNull();

		for (const end of held.splice(0)) end();
		await vi.waitFor(() => expect(notes.indexed).toBe(true));
		flushSync();

		expect(query.querySelector('.count')!.textContent).toBe('2 results');
		expect(query.querySelectorAll('.row')).toHaveLength(2);
		// opened before the base, so the cursor is still on the field
		expect(app.queryCur(pane)).toBe(0);
		expect(counts()).toEqual(['2', '2', '2']);
		expect(pins().map(([label]) => label)).toEqual([
			'kelp, 2 notes',
			'tag:sea kelp, 2 notes',
			'tag:sea, 2 notes'
		]);
		prefs.set('nav', 'rail');
		flushSync();
		expect(pins()).toEqual([
			['kelp, 2 notes', 'kelp · 2'],
			['tag:sea kelp, 2 notes', 'tag:sea kelp · 2'],
			['tag:sea, 2 notes', 'tag:sea · 2']
		]);
		expect(sheetCounts()).toEqual([
			['kelp', '2'],
			['tag:sea kelp', '2'],
			['tag:sea', '2']
		]);
		expect(list.querySelectorAll('li a')).toHaveLength(2);

		app.openQuery('moss');
		expect((app.focused() as QueryPaneState).cur).toBe(1);
		search.query('zzz');
		flushSync();
		expect(list.querySelector('li.empty')!.textContent.trim()).toBe('No notes match.');
	});
});
