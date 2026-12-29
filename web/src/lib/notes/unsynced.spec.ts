import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Delivery, forgetUnsynced, type Link, unsyncedIds, UnsyncedDoc } from './unsynced';

const up: Link = { wsconnected: true, synced: true };
const down: Link = { wsconnected: false, synced: false };

function delivery() {
	let link: Link = down;
	const asked: number[] = [];
	const v = new Delivery(
		() => link,
		(token) => asked.push(token)
	);
	return {
		v,
		set: (l: Link) => (link = l),
		asks: () => asked.length,
		answer: () => v.answered(asked.shift()!)
	};
}

describe('Delivery', () => {
	it('holds with nothing made once the socket is up and synced', () => {
		const t = delivery();
		expect(t.v.settled()).toBe(false);
		t.set({ ...up, synced: false });
		expect(t.v.settled()).toBe(false);
		t.set(up);
		expect(t.v.settled()).toBe(true);
		expect(t.asks()).toBe(0);
	});

	it('only holds an update once the server echoes a token asked after it', () => {
		const t = delivery();
		t.set(up);
		t.v.made();
		expect(t.v.settled()).toBe(false);
		expect(t.v.settled()).toBe(false);
		expect(t.asks()).toBe(1);
		t.answer();
		expect(t.v.settled()).toBe(true);
	});

	it('does not count an update made while the echo was in flight', () => {
		const t = delivery();
		t.set(up);
		t.v.made();
		t.v.ask();
		t.v.made();
		t.answer();
		expect(t.v.settled()).toBe(false);
		expect(t.asks()).toBe(1);
		t.answer();
		expect(t.v.settled()).toBe(true);
	});

	it('holds a mark that later updates do not move', () => {
		const t = delivery();
		t.set(up);
		t.v.made();
		const mark = t.v.mark;
		expect(t.v.settled(mark)).toBe(false);
		t.v.made();
		t.answer();
		t.v.made();
		expect(t.v.settled(mark)).toBe(true);
		expect(t.v.settled()).toBe(false);
	});

	it('only asks while up, and again on the next socket when one closed unanswered', () => {
		const t = delivery();
		t.v.made();
		t.v.ask();
		expect(t.asks()).toBe(0);
		t.set(up);
		t.v.ask();
		t.v.closed();
		expect(t.v.settled()).toBe(false);
		expect(t.asks()).toBe(2);
	});

	it('takes an echo that arrives after its socket closed', () => {
		const t = delivery();
		t.set(up);
		t.v.made();
		t.v.ask();
		t.v.closed();
		t.answer();
		expect(t.v.settled()).toBe(true);
	});
});

function doc(id: string) {
	const link = delivery();
	const due: Array<() => void> = [];
	const d = new UnsyncedDoc(id, link.v, (f) => due.push(f));
	return {
		d,
		edit: () => {
			link.v.made();
			d.edited();
		},
		answer: link.answer,
		asks: link.asks,
		set: link.set,
		run: () => due.splice(0).forEach((f) => f()),
		pending: () => due.length
	};
}

let stored: Map<string, string>;

beforeEach(() => {
	stored = new Map();
	vi.stubGlobal('localStorage', {
		getItem: (k: string) => stored.get(k) ?? null,
		setItem: (k: string, v: string) => void stored.set(k, v)
	});
});

afterEach(() => {
	for (const id of unsyncedIds()) forgetUnsynced(id);
	vi.unstubAllGlobals();
});

describe('UnsyncedDoc', () => {
	it('keeps an edit made offline until the server answers after a sync', () => {
		const t = doc('a');
		t.edit();
		t.run();
		expect(unsyncedIds()).toEqual(['a']);
		t.set(up);
		t.d.synced();
		t.run();
		expect(unsyncedIds()).toEqual(['a']);
		t.answer();
		t.run();
		expect(unsyncedIds()).toEqual([]);
	});

	it('only asks once the typing stops, and forgets the edit on the echo', () => {
		const t = doc('a');
		t.set(up);
		t.edit();
		t.run();
		t.edit();
		t.run();
		expect(t.asks()).toBe(0);
		expect(unsyncedIds()).toEqual(['a']);
		t.run();
		expect(t.asks()).toBe(1);
		expect(unsyncedIds()).toEqual(['a']);
		t.answer();
		t.run();
		expect(unsyncedIds()).toEqual([]);
	});

	it('marks again on an edit after the echo that cleared it', () => {
		const t = doc('a');
		t.set(up);
		t.edit();
		t.run();
		t.run();
		t.answer();
		t.run();
		expect(unsyncedIds()).toEqual([]);
		t.set(down);
		t.edit();
		t.run();
		expect(unsyncedIds()).toEqual(['a']);
	});

	it('does not clear an edit that lands after a sync but before its check', () => {
		const t = doc('a');
		t.set(up);
		t.d.synced();
		t.set(down);
		t.edit();
		t.run();
		expect(unsyncedIds()).toEqual(['a']);
	});

	it('keeps the mark an edit made, but checks nothing once released', () => {
		const t = doc('a');
		t.edit();
		expect(unsyncedIds()).toEqual(['a']);
		t.d.release();
		forgetUnsynced('a');
		t.run();
		expect(unsyncedIds()).toEqual([]);
	});

	it('arms one check per burst of edits', () => {
		const t = doc('a');
		t.edit();
		t.edit();
		t.edit();
		expect(t.pending()).toBe(1);
	});
});
