import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '$lib/styles/tokens.css';
import '$lib/styles/base.css';
import '$lib/styles/presence.css';

import type { NoteDocHandle } from './docs-chunk';
import { fakePeer, type FakePeer } from './fake-peers';
import { watchInk } from './ink';
import { indexOf } from './presence';
import type { ReaderView } from './reader-presence';
import { followed, Together } from './together.svelte';

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => Promise.resolve({ user: { id: 'u1' } }) } }));

const BODY = 'first para\n\nsecond para\n\nthird para\n\nfourth para';
const LINES = [0, 2, 4, 6];

type OpenBlock = NonNullable<ReaderView['open']>;

let together: Together | null = null;
let host: HTMLElement | null = null;

/** `body` is the store's copy, which can be ahead of the doc. */
function reader(text: Y.Text, awareness: Awareness, body = text.toString()) {
	const host = document.createElement('div');
	host.style.cssText = 'position: relative; height: 80px; overflow-y: auto; width: 300px';
	const blocks = LINES.map((line) => {
		const el = document.createElement('p');
		el.style.cssText = 'height: 60px; margin: 0';
		el.textContent = body.split('\n')[line]!;
		host.append(el);
		return { el, line, lend: line };
	});
	document.body.append(host);
	const handle = {
		live: null,
		whenReady: Promise.resolve({ content: text, awareness }),
		release() {}
	} as unknown as NoteDocHandle;
	let open: (OpenBlock & { line?: number }) | null = null;
	let lag = 0;
	const view = () => ({
		host,
		scroller: host,
		body,
		blocks: blocks.filter((b) => b.line !== open?.line),
		chrome: () => false,
		open
	});
	const together = new Together(handle, view);
	// the store no-ops on an equal body, so nothing re-renders
	const render = () => {
		if (text.toString() === body) return;
		body = text.toString();
		for (const b of blocks) b.el.textContent = body.split('\n')[b.line]!;
		together.refresh();
	};
	text.observe(() => {
		if (open) return;
		if (lag) setTimeout(render, lag);
		else render();
	});
	const openBlock = (line: number) => {
		const [from, block] = [body.indexOf(body.split('\n')[line]!), body.split('\n')[line]!];
		open = { line, head: body.slice(0, from), tail: body.slice(from + block.length) };
		together.refresh();
	};
	const openNew = (block: OpenBlock) => {
		open = block;
		together.refresh();
	};
	const thaw = () => {
		open = null;
		render();
	};
	const delay = (ms: number) => (lag = ms);
	return { host, together, openBlock, openNew, thaw, delay };
}

function open() {
	const ydoc = new Y.Doc();
	const text = ydoc.getText('content');
	text.insert(0, BODY);
	const awareness = new Awareness(ydoc);
	const r = reader(text, awareness);
	host = r.host;
	together = r.together;
	return { text, awareness, ...r, target: { text, awareness } };
}

const carets = () => [...host!.querySelectorAll<HTMLElement>('.peer-layer .peer-caret')];
/** The reader presence is up once it publishes this reader's view. */
const live = (awareness: Awareness) =>
	vi.waitFor(() => expect(awareness.getLocalState()?.viewport ?? null).not.toBeNull());
const tick = () => new Promise((r) => setTimeout(r, 50));

afterEach(() => {
	together?.destroy();
	host?.remove();
	together = null;
	host = null;
});

describe('Together', () => {
	it('draws and publishes nothing while this client is alone', async () => {
		const { awareness } = open();
		await tick();
		expect(host!.querySelector('.peer-layer')).toBeNull();
		expect(awareness.getLocalState()?.viewport).toBeUndefined();
	});

	it('draws another person with a flag, and this user’s device bare', async () => {
		const { target } = open();
		fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' }).moveTo(3);
		fakePeer(target, { id: 'u1', name: 'me', color: '#39ac99' }).moveTo(14);
		// every caret counts as this user's until auth.me resolves
		const flagged = () => carets().filter((c) => c.querySelector('.peer-flag'));
		await vi.waitFor(() => expect([carets().length, flagged().length]).toEqual([2, 1]));
		const ana = flagged()[0]!;
		const mine = carets().find((c) => c !== ana);
		expect(ana.querySelector<HTMLElement>('.peer-flag')?.dataset.name).toBe('ana');
		expect(host!.querySelector('.peer-layer')?.getAttribute('aria-hidden')).toBe('true');
		expect(ana.getAttribute('aria-hidden')).toBe('true');
		expect(host!.textContent).not.toContain('ana');
		expect(mine!.querySelector('.peer-flag')).toBeNull();
		expect(together!.here).toEqual(['ana']);
		const s = document.createRange();
		s.setStart(host!.firstChild!.firstChild!, 3);
		s.setEnd(host!.firstChild!.firstChild!, 4);
		const want = s.getBoundingClientRect().left - host!.getBoundingClientRect().left;
		expect(parseFloat(ana.style.left)).toBeCloseTo(want, 0);
	});

	it('shows a person’s fresh typing in the reader as drying ink', async () => {
		const { target, text, awareness } = open();
		watchInk(text, awareness, () => true);
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		await live(awareness);
		ana.type(BODY.indexOf('second'), 'a ');
		await vi.waitFor(() => {
			const inked: string[] = [];
			CSS.highlights.forEach((h) => h.forEach((r) => inked.push(r.toString())));
			expect(inked).toEqual(['a ']);
		});
	});

	it('draws nothing over a reader still showing an older body', async () => {
		const { target, text, awareness, openBlock, thaw } = open();
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		ana.moveTo(BODY.indexOf('third'));
		await vi.waitFor(() => expect(carets()).toHaveLength(1));
		await vi.waitFor(() => expect(awareness.getLocalState()?.viewport).toBeTruthy());
		const published = awareness.getLocalState()?.viewport;
		openBlock(2);
		ana.type(0, 'a much longer opening line ');
		ana.moveTo(BODY.indexOf('third') + 27);
		await vi.waitFor(() => expect(carets()).toHaveLength(0));
		host!.scrollTop = 130;
		await new Promise((r) => setTimeout(r, 300));
		expect(awareness.getLocalState()?.viewport).toBe(published);
		// the scroll the frozen reader couldn't publish goes out once it can
		thaw();
		await vi.waitFor(() =>
			expect(indexOf(awareness.getLocalState()?.viewport, text)).toBe(
				text.toString().indexOf('third')
			)
		);
	});

	it.each([
		['this user', (text: Y.Text) => text.insert(BODY.indexOf('second'), 'more ')],
		['the other person', (_: Y.Text, ana: FakePeer) => ana.type(BODY.indexOf('second'), 'more ')]
	])('draws carets around an open block that %s types in', async (_, type) => {
		const { target, text, openBlock } = open();
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		const ben = fakePeer(target, { id: 'u3', name: 'ben', color: '#39ac99' });
		ana.moveTo(BODY.indexOf('second'));
		ben.moveTo(BODY.indexOf('third') + 2);
		await vi.waitFor(() => expect(carets()).toHaveLength(2));
		const { left, top } = carets()[1]!.style;
		openBlock(2);
		await vi.waitFor(() => expect(carets()).toHaveLength(1));
		type(text, ana);
		host!.children[1]!.setAttribute('style', 'height: 90px; margin: 0');
		await vi.waitFor(() => expect(carets()[0]?.style.top).toBe(`${parseFloat(top) + 30}px`));
		expect(carets()).toHaveLength(1);
		expect(carets()[0]!.style.left).toBe(left);
	});

	it.each([
		['before the first remote edit', '\n\n', ''],
		['after a remote edit', '', ''],
		['after a remote edit, with a space at the end of the block above', '', ' ']
	])('draws the carets next to a new block %s', async (_, below, space) => {
		const { target, text, openNew } = open();
		const end = BODY.indexOf('\n\nthird');
		const from = end + space.length + 2;
		openNew({
			head: BODY.slice(0, end),
			tail: below + BODY.slice(end + 2),
			range: () => [from, from + 3]
		});
		text.insert(end, `${space}\n\nnew`);
		fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' }).moveTo(end + space.length);
		fakePeer(target, { id: 'u3', name: 'ben', color: '#39ac99' }).moveTo(from + 5);
		fakePeer(target, { id: 'u4', name: 'cam', color: '#7339ac' }).moveTo(from + 3);
		await vi.waitFor(() => expect(together!.here).toHaveLength(3));
		await vi.waitFor(() => expect(carets()).toHaveLength(2));
		const [ana, ben] = carets().map((c) => c.style);
		const rows = [...host!.querySelectorAll('p')].map((p) => p.offsetTop);
		expect(parseFloat(ana!.top)).toBeGreaterThanOrEqual(rows[1]!);
		expect(parseFloat(ana!.top)).toBeLessThan(rows[2]!);
		expect(parseFloat(ana!.left)).toBeGreaterThan(0);
		expect(parseFloat(ben!.top)).toBeGreaterThanOrEqual(rows[2]!);
		expect(parseFloat(ben!.left)).toBe(0);
	});

	it('draws a caret once a doc opened behind the rendered body catches up to it', async () => {
		const stale = new Y.Doc();
		const text = stale.getText('content');
		text.insert(0, BODY.slice(0, BODY.indexOf('\n\nfourth')));
		const server = new Y.Doc();
		Y.applyUpdate(server, Y.encodeStateAsUpdate(stale));
		server.getText('content').insert(text.length, BODY.slice(text.length));
		const awareness = new Awareness(stale);
		const r = reader(text, awareness, BODY);
		host = r.host;
		together = r.together;
		fakePeer({ text, awareness }, { id: 'u2', name: 'ana', color: '#ac3973' }).moveTo(3);
		await vi.waitFor(() => expect(together!.here).toEqual(['ana']));
		await tick();
		expect(carets()).toHaveLength(0);
		Y.applyUpdate(stale, Y.encodeStateAsUpdate(server, Y.encodeStateVector(stale)), 'remote');
		await vi.waitFor(() => expect(carets()).toHaveLength(1));
	});

	it('keeps a caret up while the reader is a coalesce window behind a peer’s typing', async () => {
		const { target, delay } = open();
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		ana.moveTo(5);
		await vi.waitFor(() => expect(carets()).toHaveLength(1));
		delay(80);
		let gone = false;
		const watch = new MutationObserver(() => (gone ||= carets().length === 0));
		watch.observe(host!, { childList: true, subtree: true });
		for (let i = 0; i < 4; i++) {
			ana.type(5 + i, 'x');
			ana.moveTo(6 + i);
			await new Promise((r) => setTimeout(r, 40));
		}
		await new Promise((r) => setTimeout(r, 150));
		watch.disconnect();
		expect(gone).toBe(false);
		expect(carets()).toHaveLength(1);
	});

	it('keeps fresh ink up while the reader is a coalesce window behind', async () => {
		const { target, text, awareness, delay } = open();
		watchInk(text, awareness, () => true);
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		await live(awareness);
		delay(80);
		const inked = () => {
			const out: string[] = [];
			CSS.highlights.forEach((h) => h.forEach((r) => out.push(r.toString())));
			return out;
		};
		ana.type(0, 'a');
		await vi.waitFor(() => expect(inked()).toEqual(['a']));
		ana.type(1, 'b');
		await new Promise((r) => requestAnimationFrame(r));
		await new Promise((r) => requestAnimationFrame(r));
		expect(inked()).toContain('a');
		await vi.waitFor(() => expect(inked().sort()).toEqual(['a', 'b']));
	});

	it('publishes the view of the pane scrolled last when two show the note', async () => {
		const { target, text, awareness } = open();
		const second = reader(text, awareness);
		const top = () => indexOf(awareness.getLocalState()?.viewport, text);
		fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		await vi.waitFor(() => expect(top()).toBe(0));
		second.host.scrollTop = 130;
		await vi.waitFor(() => expect(top()).toBe(BODY.indexOf('third')));
		const third = reader(text, awareness);
		await vi.waitFor(() => expect(third.host.querySelector('.peer-layer')).toBeNull());
		await new Promise((r) => setTimeout(r, 300));
		expect(top()).toBe(BODY.indexOf('third'));
		third.together.destroy();
		third.host.remove();
		host!.scrollTop = 70;
		await vi.waitFor(() => expect(top()).toBe(BODY.indexOf('second')));
		second.together.destroy();
		second.host.remove();
	});

	it('only publishes the top visible block while someone else is here', async () => {
		const { target, text, awareness } = open();
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		await vi.waitFor(() => expect(awareness.getLocalState()?.viewport).toBeTruthy());
		host!.scrollTop = 130;
		await vi.waitFor(() =>
			expect(indexOf(awareness.getLocalState()?.viewport, text)).toBe(BODY.indexOf('third'))
		);
		ana.leave();
		await vi.waitFor(() => expect(awareness.getLocalState()?.viewport).toBeNull());
	});

	it('follows a person from a click on their caret, until the reader scrolls or clicks again', async () => {
		const { target } = open();
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		ana.moveTo(3);
		ana.set('viewport', Y.createRelativePositionFromTypeIndex(ana.text, BODY.indexOf('third')));
		await vi.waitFor(() => expect(carets()).toHaveLength(1));
		const reached: string[] = [];
		host!.addEventListener('click', () => reached.push('click'));
		host!.addEventListener('pointerdown', () => reached.push('pointerdown'));
		const head = () => carets()[0]!.querySelector<HTMLElement>('.peer-hit')!;
		const flag = () => carets()[0]!.querySelector<HTMLElement>('.peer-flag')!;
		const press = (el: HTMLElement) => {
			el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
			el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
			el.click();
		};

		expect(getComputedStyle(carets()[0]!).cursor).toBe('pointer');
		press(head());
		expect(followed.name).toBe('ana');
		expect(reached).toEqual([]);
		press(head());
		// a redraw between press and release sends the click to the layer
		head().dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
		host!.querySelector<HTMLElement>('.peer-layer')!.click();
		expect(reached).toEqual([]);
		expect(followed.name).toBe('ana');
		await vi.waitFor(() => expect(host!.scrollTop).toBe(120));
		ana.set('viewport', Y.createRelativePositionFromTypeIndex(ana.text, BODY.indexOf('second')));
		await vi.waitFor(() => expect(host!.scrollTop).toBe(60));
		press(head());
		expect(together!.following).toBeNull();
		expect(followed.name).toBeNull();

		press(flag());
		expect(together!.following?.name).toBe('ana');
		window.dispatchEvent(new WheelEvent('wheel'));
		expect(together!.following).toBeNull();

		press(head());
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
		expect(together!.following?.name).toBe('ana');
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
		expect(together!.following).toBeNull();

		press(head());
		ana.leave();
		await vi.waitFor(() => expect(together!.following).toBeNull());
		expect(followed.name).toBeNull();
	});

	it('follows the device that publishes a view when a person has two', async () => {
		const { target } = open();
		const editing = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		const reading = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		editing.moveTo(3);
		reading.set(
			'viewport',
			Y.createRelativePositionFromTypeIndex(reading.text, BODY.indexOf('fourth'))
		);
		await vi.waitFor(() => expect(carets()).toHaveLength(1));
		carets()[0]!
			.querySelector<HTMLElement>('.peer-hit')!
			.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
		await vi.waitFor(() => expect(host!.scrollTop).toBeGreaterThan(100));
	});

	it('draws this user’s other device with no way to follow it', async () => {
		const { target } = open();
		fakePeer(target, { id: 'u1', name: 'me', color: '#39ac99' }).moveTo(3);
		await vi.waitFor(() => expect(carets()).toHaveLength(1));
		expect(carets()[0]!.dataset.peer).toBeUndefined();
		expect(carets()[0]!.querySelector('.peer-hit')).toBeNull();
		expect(getComputedStyle(carets()[0]!).pointerEvents).toBe('none');
	});
});
