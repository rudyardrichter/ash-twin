import { afterEach, describe, expect, it, vi } from 'vitest';

import { keysOf } from './tabs-testing';
import { Delivery, forgetUnsynced, isUnsynced, type Link, UnsyncedDoc } from './unsynced';

const up: Link = { wsconnected: true, synced: true };
let n = 0;

afterEach(() => vi.restoreAllMocks());

describe('an unsent mark', () => {
	it('leaves the list at the settle check of its doc while storage refuses every write', () => {
		const id = `unsent-${Date.now()}-${n++}`;
		const due: (() => void)[] = [];
		const asked: number[] = [];
		const delivery = new Delivery(
			() => up,
			(token) => asked.push(token)
		);
		const doc = new UnsyncedDoc(id, delivery, (f) => due.push(f));
		delivery.made();
		doc.edited();
		const refused = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new DOMException('full', 'QuotaExceededError');
		});
		while (asked.length === 0) due.splice(0).forEach((f) => f());
		delivery.answered(asked[0]!);
		due.splice(0).forEach((f) => f());
		expect(isUnsynced(id)).toBe(false);
		refused.mockRestore();
		expect(isUnsynced(id)).toBe(false);
		expect(keysOf('ashtwin:unsynced', id)).toEqual([]);
		forgetUnsynced(id);
	});
});
