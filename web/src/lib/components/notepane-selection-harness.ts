// Each spec file that uses this harness should mock `$lib/notes/docs-chunk` itself.

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach } from 'vitest';

import { loadBlockEditor, loadParaEditor } from '$lib/app/editor-chunk';
import { handleKeydown } from '$lib/app/keys';
import { prefs } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import { isMac } from '$lib/dom';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import NotePane from './NotePane.svelte';
import Stack from './Stack.svelte';

/** The shortcut modifier of this machine, for `press` and for `userEvent`. */
export const MOD = isMac() ? { metaKey: true } : { ctrlKey: true };
export const MOD_KEY = isMac() ? 'Meta' : 'Control';

export const NOTE: Note = {
	id: 'n1',
	title: 'selection fixture',
	body: '',
	tags: [],
	created_at: '2026-01-01T12:00:00Z',
	updated_at: '2026-01-01T12:00:00Z'
};

function must<T>(x: T | null | undefined, what: string): T {
	if (x === null || x === undefined) throw new Error(`no ${what}`);
	return x;
}

export let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
let fixture = NOTE;

export const pane = () => app.panes[0] as NotePaneState;
export const body = () => must(notes.byId('n1'), 'note').body;
export const editorEl = () => host.querySelector<HTMLElement>('.blk');
export const selected = () => document.getSelection()?.toString() ?? '';

interface Opened {
	closed?: number[];
	tags?: string[];
	/** Mounts the stack, which draws the format bar, and not the pane alone. */
	stack?: boolean;
}

export function open(text: string, { closed = [], tags = [], stack = false }: Opened = {}) {
	if (comp) void unmount(comp);
	fixture = { ...NOTE, tags };
	notes.all = [{ ...fixture, body: text }];
	app.panes = [{ type: 'note', id: 'n1', cur: 0, closed }];
	app.focus = 0;
	comp = stack
		? mount(Stack, { target: host })
		: mount(NotePane, { target: host, props: { pane: pane(), width: 700 } });
	flushSync();
}

/** Resolves after both editor chunks loaded and an opening editor mounted. */
export async function settled() {
	flushSync();
	await Promise.all([loadBlockEditor(), loadParaEditor()]);
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
	await tick();
}

/** The `nth` drawn text node of the body that contains `s`, and the offset of
    the start of `s` in it, or of its end. */
export function pointOf(s: string, end: boolean, nth = 0): [Text, number] {
	const walk = document.createTreeWalker(
		must(host.querySelector('.body'), 'body'),
		NodeFilter.SHOW_TEXT
	);
	let seen = 0;
	for (let n = walk.nextNode(); n; n = walk.nextNode()) {
		const t = n as Text;
		const i = t.data.indexOf(s);
		if (i < 0 || t.parentElement!.closest('.kp-probe, .tagrow')) continue;
		if (seen++ === nth) return [t, end ? i + s.length : i];
	}
	throw new Error(`no drawn "${s}"`);
}

export function select(a: string, b = a, nth = 0) {
	const [s, so] = pointOf(a, false);
	const [e, eo] = pointOf(b, true, nth);
	must(document.getSelection(), 'selection').setBaseAndExtent(s, so, e, eo);
}

export function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
	const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
	handleKeydown(e);
	flushSync();
	return e;
}

/** Call once in a spec file, before the file's hooks. */
export function useSelectionHarness() {
	beforeEach(() => {
		prefs.set('vim', 'off');
		prefs.set('justify', 'off');
		notes.update = async (_id, patch) => ({ ...fixture, ...patch });
		saves.drain = () => Promise.resolve();
		if (app.mode !== 'reader') app.exitEditor(null);
		app.overlay = null;
		app.surface = null;
		host = document.createElement('div');
		host.style.width = '700px';
		document.body.append(host);
	});

	afterEach(() => {
		if (app.mode !== 'reader') app.exitEditor(null);
		document.getSelection()?.removeAllRanges();
		if (comp) void unmount(comp);
		comp = null;
		host.remove();
		app.panes = [];
		prefs.set('justify', 'kp');
	});
}
