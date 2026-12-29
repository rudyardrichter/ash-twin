// The 80 ms in the test names is SYNC_COALESCE_MS in docs.svelte.ts.

import { flushSync } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebsocketProvider } from 'y-websocket';

import { prefs } from '$lib/app/prefs.svelte';
import { app } from '$lib/app/state.svelte';

import {
	body,
	coalesce,
	doc,
	holds,
	host,
	key,
	open,
	pane,
	peer,
	reader,
	settled,
	tags,
	text,
	type,
	useDocHarness
} from './notepane-doc-harness';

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

useDocHarness(made);

it('the store holds a peer’s edit by the next task', async () => {
	await open('- a');
	await peer.type(3, '!');
	expect(body()).toBe('- a!');
});

describe('a READER write in the 80 ms after a peer’s edit', () => {
	it.each([
		{ op: 'dd', start: '- a\n- b\n- c', cur: 0, after: '- b\n- c!' },
		{ op: '>>', start: '- a\n- b\n- c', cur: 1, after: '- a\n  - b\n- c!' },
		{ op: 'x', start: '- [ ] a\n- [ ] c', cur: 0, after: '- [x] a\n- [ ] c!' },
		{ op: 'P', start: '- a\n- b\n- c', cur: 1, after: '- a\n- a\n- b\n- c!', yank: 'yy' }
	])('$op keeps the edit', async ({ op, start, cur, after, yank }) => {
		await open(start);
		if (yank) reader(yank);
		await peer.type(start.length, '!');
		pane().cur = cur;
		reader(op);
		await holds(after);
	});

	it('u keeps the edit', async () => {
		await open('- a\n- b\n- c');
		reader('dd');
		await coalesce();
		await peer.type('- b\n- c'.length, '!');
		reader('u');
		await holds('- a\n- b\n- c!');
	});

	it('a checkbox click ticks the box clicked', async () => {
		await open('- [ ] moss\n- [ ] fern');
		await peer.type(0, '- [ ] z\n');
		const moss = [...host.querySelectorAll('[data-stop]')].find((el) =>
			el.textContent?.includes('moss')
		);
		moss!.querySelector<HTMLElement>('.cb')!.click();
		await holds('- [ ] z\n- [x] moss\n- [ ] fern');
	});

	it('the line menu acts on the lines it opened on, where the edit moved them', async () => {
		await open('- [ ] a\n- [ ] b\n- [ ] c');
		host
			.querySelector(`[data-stop="2"]`)!
			.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
		await peer.type(0, '- [ ] z\n');
		app.lineMenu!.activate(0);
		await holds('- [ ] z\n- [ ] a\n- [ ] b\n- [x] c');
	});
});

describe('a write that splices more than once', () => {
	it.each([
		{ op: 'dd', after: '1. a\n2. c\n3. d' },
		{ op: 'ddu', after: '1. a\n2. b\n3. c\n4. d' }
	])('$op reaches a peer as one update', async ({ op, after }) => {
		await open('1. a\n2. b\n3. c\n4. d');
		pane().cur = 1;
		if (op === 'ddu') {
			reader('dd');
			await coalesce();
		}
		let updates = 0;
		const count = () => updates++;
		doc.content.doc!.on('update', count);
		reader(op === 'ddu' ? 'u' : 'dd');
		doc.content.doc!.off('update', count);
		expect(updates).toBe(1);
		await holds(after);
	});
});

describe('a session opened in the 80 ms after a peer’s edit', () => {
	it('leaves u nothing of the edit to take back', async () => {
		await open('- a\n- b\n- c');
		await peer.type('- a\n- b\n- c'.length, '!');
		app.enterInsert('A');
		await settled();
		key('Escape');
		key('Escape');
		expect(app.mode).toBe('reader');
		reader('u');
		await holds('- a\n- b\n- c!');
	});

	it('opens the line `o` asked for', async () => {
		await open('- a\n- b\n- c');
		await peer.type('- a\n- b\n- c'.length, '!');
		app.enterInsert('o');
		await settled();
		type('new');
		key('Escape');
		key('Escape');
		await holds('- a\n- new\n- b\n- c!');
	});
});

describe('a tag row write in the 80 ms after a peer’s tag edit', () => {
	it('adds to the peer’s tags', async () => {
		await open('body');
		await peer.tag(['p1']);
		reader('tA');
		app.tagRow!.commitInput('mine');
		expect(doc.meta.get('tags')).toEqual(['p1', 'mine']);
		await coalesce();
		expect(tags()).toEqual(['p1', 'mine']);
	});

	it('only removes the chip under the cursor', async () => {
		await open('body', ['t1', 't2']);
		await peer.tag(['t1', 't2', 'p1']);
		reader('t');
		reader('x');
		expect(doc.meta.get('tags')).toEqual(['t2', 'p1']);
		await coalesce();
		expect(tags()).toEqual(['t2', 'p1']);
	});
});

describe('a line a peer adds above an open block', () => {
	afterEach(() => prefs.set('justify', 'kp'));

	const typed = (blk: Element, data: string) =>
		blk.dispatchEvent(
			new InputEvent('beforeinput', {
				inputType: 'insertText',
				data,
				bubbles: true,
				cancelable: true
			})
		);

	it.each([
		{ justify: 'kp', editor: '.blk.kp', put: (blk: Element) => typed(blk, '!') },
		{ justify: 'off', editor: '.blk .cm-editor', put: () => type('!') }
	] as const)('leaves the editor open and typing in its block ($editor)', async (c) => {
		prefs.set('vim', 'off');
		prefs.set('justify', c.justify);
		await open('First.\n\nSecond.\n\nThird.');
		app.editBlock(pane(), 2, 'First.\n\nSec'.length);
		await settled();
		await vi.waitFor(() => expect(host.querySelector(c.editor)).toBeTruthy());
		const blk = host.querySelector('.blk')!;
		await peer.type(0, 'Zero.\n\n');
		await coalesce();
		flushSync();
		expect(host.querySelector('.blk')).toBe(blk);
		expect(blk.contains(document.activeElement)).toBe(true);
		c.put(blk);
		expect(text()).toBe('Zero.\n\nFirst.\n\nSec!ond.\n\nThird.');
	});
});
