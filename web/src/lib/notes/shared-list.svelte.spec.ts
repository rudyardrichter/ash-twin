// Two lists on one key stand for two tabs. A write in a window sends that
// window no `storage` event, so the spec sends it.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SharedList, type ListChange } from './shared-list';
import { Device } from './tabs-testing';

let n = 0;
const key = () => `ashtwin:spec-list:${Date.now()}:${n++}`;

function tabs(strict = false) {
	const k = key();
	return { key: k, a: new SharedList(k, strict), b: new SharedList(k, strict) };
}

const event = (k: string | null) => window.dispatchEvent(new StorageEvent('storage', { key: k }));
const told = (k: string, id: string) => event(`${k}/${id}`);

const keyed = (k: string) =>
	Object.keys(localStorage)
		.filter((name) => name.startsWith(`${k}/`))
		.map((name) => name.slice(k.length + 1))
		.sort();

function changes(list: SharedList): ListChange[] {
	const seen: ListChange[] = [];
	list.onChange((c) => seen.push(c));
	return seen;
}

afterEach(() => vi.restoreAllMocks());

describe('a list that two tabs write', () => {
	it('stores each id under a key of its own', () => {
		const { key, a, b } = tabs();
		a.add('one');
		b.add('two');
		expect(keyed(key)).toEqual(['one', 'two']);
		expect(localStorage.getItem(key)).toBeNull();
		a.delete(['one']);
		expect(keyed(key)).toEqual(['two']);
	});

	it('reads an id again on its storage event', () => {
		const { key, a, b } = tabs();
		const seen = changes(b);
		a.add('one');
		expect(b.has('one')).toBe(false);
		told(key, 'one');
		expect(b.has('one')).toBe(true);
		expect(seen).toEqual([{ added: ['one'], removed: [], own: false }]);
		a.delete(['one']);
		told(key, 'one');
		expect(b.has('one')).toBe(false);
		expect(seen[1]).toEqual({ added: [], removed: ['one'], own: false });
	});

	it('leaves the list alone on an event for another key', () => {
		const { key, a, b } = tabs();
		a.add('one');
		event('ashtwin:something-else');
		event(`${key}:more/one`);
		expect(b.has('one')).toBe(false);
	});

	it('reads again when storage was cleared', () => {
		const { key, a, b } = tabs();
		a.add('one');
		told(key, 'one');
		localStorage.removeItem(`${key}/one`);
		event(null);
		expect(a.has('one')).toBe(false);
		expect(b.has('one')).toBe(false);
	});

	it('tells of another tab’s id once', () => {
		const { key, a, b } = tabs();
		const seen = changes(b);
		a.add('one');
		b.add('two');
		told(key, 'one');
		told(key, 'one');
		expect(seen).toEqual([
			{ added: ['two'], removed: [], own: true },
			{ added: ['one'], removed: [], own: false }
		]);
	});

	it('has another tab’s id by hasNow, before the event', () => {
		const { key, a, b } = tabs();
		const seen = changes(b);
		a.add('one');
		expect(b.hasNow('one')).toBe(true);
		told(key, 'one');
		expect(seen).toEqual([{ added: ['one'], removed: [], own: false }]);
		a.delete(['one']);
		expect(b.hasNow('one')).toBe(false);
	});

	it('passes the same test as a strict list, as the list of encrypted notes is', () => {
		const { key, a, b } = tabs(true);
		expect(a.add('listed-in-a')).toBe(true);
		expect(b.add('listed-in-b')).toBe(true);
		expect(keyed(key)).toEqual(['listed-in-a', 'listed-in-b']);
		expect(a.has('listed-in-b')).toBe(false);
		told(key, 'listed-in-b');
		expect(a.has('listed-in-b')).toBe(true);
	});
});

describe('storage that refuses a write', () => {
	const refuse = () =>
		vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new DOMException('full', 'QuotaExceededError');
		});

	it('keeps the id out of a strict list', () => {
		const { a } = tabs(true);
		refuse();
		expect(a.add('one')).toBe(false);
		expect(a.has('one')).toBe(false);
		expect(a.ids()).toEqual([]);
	});

	it('keeps the id in the tab for a list that is not strict', () => {
		const { key, a, b } = tabs();
		const seen = changes(a);
		const refused = refuse();
		expect(a.add('one')).toBe(true);
		expect(a.has('one')).toBe(true);
		expect(seen).toEqual([{ added: ['one'], removed: [], own: true }]);
		refused.mockRestore();
		b.add('two');
		told(key, 'two');
		expect(a.ids().sort()).toEqual(['one', 'two']);
		a.delete(['one']);
		expect(a.has('one')).toBe(false);
	});

	it('takes a removal', () => {
		const { key, a } = tabs();
		a.add('one');
		refuse();
		expect(a.delete(['one'])).toBe(true);
		expect(keyed(key)).toEqual([]);
	});
});

describe('the array of an older version', () => {
	const K = 'ashtwin:older';

	it('ignores stored text that is not a list of ids', () => {
		const k = key();
		localStorage.setItem(k, '{"not":"a list"}');
		expect(new SharedList(k).ids()).toEqual([]);
		localStorage.setItem(k, '["a",3,null,"b"]');
		expect(new SharedList(k).ids()).toEqual(['a', 'b']);
	});

	it('is in the list of two tabs that load at once, and a delete takes an id out of it', () => {
		const device = new Device();
		device.stored.set(K, JSON.stringify(['x', 'y']));
		const [one, two] = [device.open(), device.open()];
		const a = one.run(() => new SharedList(K));
		const b = two.run(() => new SharedList(K));
		expect([a.ids().sort(), b.ids().sort()]).toEqual([
			['x', 'y'],
			['x', 'y']
		]);
		one.run(() => a.delete(['x']));
		device.settle();
		expect(b.ids()).toEqual(['y']);
		const fresh = device.open();
		expect(fresh.run(() => new SharedList(K).ids())).toEqual(['y']);
	});

	it('takes each change of a tab while it exists, so that a tab of the older version reads the ids too', () => {
		const device = new Device();
		device.stored.set(K, '[]');
		const tab = device.open();
		const list = tab.run(() => new SharedList(K));
		tab.run(() => list.add('y'));
		expect(device.stored.get(K)).toBe('["y"]');
		tab.run(() => list.delete(['y']));
		expect(device.stored.get(K)).toBe('[]');
		const none = new Device();
		const other = none.open();
		const fresh = other.run(() => new SharedList(K));
		other.run(() => fresh.add('y'));
		expect(none.stored.get(K)).toBeUndefined();
	});

	it('stays, also empty, since a tab of the older version reads its removal as a sign-out', () => {
		const device = new Device();
		device.stored.set(K, JSON.stringify(['x']));
		const tab = device.open();
		const list = tab.run(() => new SharedList(K));
		tab.run(() => list.delete(['x']));
		expect(device.stored.get(K)).toBe('[]');
	});

	it('takes what a tab of the older version adds and deletes', () => {
		const device = new Device();
		device.stored.set(K, JSON.stringify(['x']));
		const [older, newer] = [device.open(), device.open()];
		const list = newer.run(() => new SharedList(K));
		const seen = changes(list);
		older.run(() => localStorage.setItem(K, JSON.stringify(['x', 'y'])));
		older.run(() => localStorage.setItem(K, JSON.stringify(['y'])));
		device.settle();
		expect(list.ids()).toEqual(['y']);
		expect(seen.flatMap((c) => c.added)).toEqual(['y']);
		expect(seen.flatMap((c) => c.removed)).toEqual(['x']);
	});

	it('keeps an id that the older tab added while a stale copy of the array dropped it', () => {
		const device = new Device();
		device.stored.set(K, JSON.stringify(['x']));
		const [older, newer] = [device.open(), device.open()];
		const list = newer.run(() => new SharedList(K));
		older.run(() => localStorage.setItem(K, JSON.stringify(['x', 'y'])));
		newer.run(() => list.delete(['x']));
		expect(device.stored.get(K)).toBe('[]');
		device.settle();
		expect(list.ids()).toEqual(['y']);
		const fresh = device.open();
		expect(fresh.run(() => new SharedList(K).ids())).toEqual(['y']);
	});
});
