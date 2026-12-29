import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { retryAll, session } from '$lib/auth/session.svelte';

import { feedOpen, feedOpens, follow, hearAsks } from './feed';

/** Closes the way a browser does. */
class FakeSocket {
	static made: FakeSocket[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((e: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	closed = false;
	constructor(readonly url: string) {
		FakeSocket.made.push(this);
	}
	close() {
		this.closed = true;
		setTimeout(() => this.onclose?.());
	}
}

const live = () => FakeSocket.made.filter((s) => !s.closed);

describe('the corpus feed socket', () => {
	let page: EventTarget & { visibilityState: string };
	let win: EventTarget;
	let stop = () => {};

	const turn = (state: 'visible' | 'hidden') => {
		page.visibilityState = state;
		page.dispatchEvent(new Event('visibilitychange'));
	};
	const start = (moved: (cursor: number) => void = () => {}) => (stop = follow(moved));

	beforeEach(() => {
		vi.useFakeTimers();
		FakeSocket.made = [];
		page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
		win = new EventTarget();
		vi.stubGlobal('document', page);
		vi.stubGlobal('window', win);
		vi.stubGlobal('location', { protocol: 'https:', host: 'ashtwin.test' });
		vi.stubGlobal('WebSocket', FakeSocket);
	});

	afterEach(() => {
		stop();
		session.required = false;
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('names each cursor the server sends', () => {
		const heard: number[] = [];
		start((cursor) => heard.push(cursor));

		expect(FakeSocket.made.map((s) => s.url)).toEqual(['wss://ashtwin.test/sync']);
		FakeSocket.made[0]!.onmessage!({ data: '41' });
		expect(heard).toEqual([41]);
	});

	it('gives the frame `ask` to the second callback and not to `moved`', () => {
		const heard: number[] = [];
		const asked = vi.fn();
		stop = follow((cursor) => heard.push(cursor), asked);

		FakeSocket.made[0]!.onmessage!({ data: 'ask' });
		expect(asked).toHaveBeenCalledOnce();
		expect(heard).toEqual([]);

		FakeSocket.made[0]!.onmessage!({ data: '12' });
		expect(heard).toEqual([12]);
		expect(asked).toHaveBeenCalledOnce();
	});

	it('only calls `moved` for a frame that is a number', () => {
		const heard: number[] = [];
		start((cursor) => heard.push(cursor));

		for (const data of ['ask', '', '1.5', 'NaN']) FakeSocket.made[0]!.onmessage!({ data });
		expect(heard).toEqual([]);
	});

	it('says that the feed is only open while a socket is open, and counts the sockets that opened', () => {
		const before = feedOpens();
		start();
		expect(feedOpen()).toBe(false);
		expect(feedOpens()).toBe(before);
		FakeSocket.made[0]!.onopen!();
		expect(feedOpen()).toBe(true);
		expect(feedOpens()).toBe(before + 1);

		turn('hidden');
		expect(feedOpen()).toBe(false);

		turn('visible');
		FakeSocket.made[1]!.onopen!();
		expect(feedOpen()).toBe(true);
		expect(feedOpens()).toBe(before + 2);
		FakeSocket.made[1]!.closed = true;
		FakeSocket.made[1]!.onclose!();
		expect(feedOpen()).toBe(false);

		vi.advanceTimersByTime(1_000);
		const third = FakeSocket.made[2]!;
		stop();
		third.onopen!();
		expect(feedOpen()).toBe(false);
		expect(feedOpens()).toBe(before + 2);
	});

	it('for a page with no notes, names the frames of an ask from one socket, which is not opened again', () => {
		const asked = vi.fn();
		const letGo = hearAsks(asked);
		expect(FakeSocket.made.map((s) => s.url)).toEqual(['wss://ashtwin.test/sync']);
		const socket = FakeSocket.made[0]!;
		socket.onmessage!({ data: '41' });
		expect(asked).not.toHaveBeenCalled();
		socket.onmessage!({ data: 'ask' });
		expect(asked).toHaveBeenCalledOnce();
		expect(feedOpen()).toBe(false);

		socket.onclose?.();
		vi.advanceTimersByTime(120_000);
		expect(FakeSocket.made).toHaveLength(1);
		letGo();
		expect(socket.closed).toBe(true);
	});

	it('holds no socket while the page is hidden and opens one when it shows', () => {
		start();

		turn('hidden');
		vi.advanceTimersByTime(120_000);
		expect(live()).toEqual([]);
		expect(FakeSocket.made).toHaveLength(1);

		turn('visible');
		expect(live()).toHaveLength(1);

		win.dispatchEvent(new Event('pageshow'));
		expect(live()).toHaveLength(1);
	});

	it('opens nothing on a hidden page, and opens on a pageshow once shown', () => {
		page.visibilityState = 'hidden';
		start();
		win.dispatchEvent(new Event('pageshow'));
		expect(FakeSocket.made).toEqual([]);

		page.visibilityState = 'visible';
		win.dispatchEvent(new Event('pageshow'));
		expect(live()).toHaveLength(1);
	});

	it('only retries while shown, and a socket let go stays let go', () => {
		start();
		const first = FakeSocket.made[0]!;
		first.closed = true;
		first.onclose!();
		vi.advanceTimersByTime(1_000);
		expect(live()).toHaveLength(1);

		turn('hidden');
		// before the hidden socket's close event fires
		turn('visible');
		vi.advanceTimersByTime(120_000);
		expect(live()).toHaveLength(1);
	});

	it('closes when the session has ended and reopens at sign-in', () => {
		const heard: number[] = [];
		start((cursor) => heard.push(cursor));

		session.required = true;
		FakeSocket.made[0]!.onmessage!({ data: '7' });
		vi.advanceTimersByTime(120_000);
		expect(heard).toEqual([]);
		expect(live()).toEqual([]);

		session.required = false;
		retryAll();
		expect(live()).toHaveLength(1);
	});

	it('takes back every listener it added, and opens nothing once stopped', () => {
		const on = [vi.spyOn(page, 'addEventListener'), vi.spyOn(win, 'addEventListener')];
		const off = [vi.spyOn(page, 'removeEventListener'), vi.spyOn(win, 'removeEventListener')];
		start();
		stop();
		expect(off.map((spy) => spy.mock.calls)).toEqual(on.map((spy) => spy.mock.calls));

		vi.advanceTimersByTime(120_000);
		turn('hidden');
		turn('visible');
		win.dispatchEvent(new Event('pageshow'));
		retryAll();
		expect(live()).toEqual([]);
	});
});
