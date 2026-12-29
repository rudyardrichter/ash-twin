import { beforeEach, describe, expect, it } from 'vitest';

import { forgetMinted, isMinted, markMinted, mintedAt, mintedIds, newNoteId } from './minted';

describe('newNoteId', () => {
	it('is a canonical lowercase ULID — the only id shape the server accepts', () => {
		for (let i = 0; i < 200; i++) {
			const id = newNoteId();
			expect(id).toMatch(/^[0-7][0-9abcdefghjkmnpqrstvwxyz]{25}$/);
		}
	});

	it('is unique across calls', () => {
		const ids = new Set(Array.from({ length: 500 }, newNoteId));
		expect(ids.size).toBe(500);
	});

	it('sorts by mint time, which is what the timestamp prefix is for', () => {
		const first = newNoteId();
		const later = newNoteId();
		// ids from the same millisecond can sort either way on the random part
		expect(later.slice(0, 10) >= first.slice(0, 10)).toBe(true);
	});

	it('mints without WebCrypto rather than blocking capture', () => {
		const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
		Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
		try {
			expect(newNoteId()).toMatch(/^[0-7][0-9abcdefghjkmnpqrstvwxyz]{25}$/);
			expect(newNoteId()).not.toBe(newNoteId());
		} finally {
			if (real) Object.defineProperty(globalThis, 'crypto', real);
		}
	});
});

describe('mintedAt', () => {
	it('reads the mint time back out of the id, to the second', () => {
		const before = Math.floor(Date.now() / 1000) * 1000;
		const at = Date.parse(mintedAt(newNoteId())!);
		expect(at).toBeGreaterThanOrEqual(before);
		expect(at).toBeLessThanOrEqual(Date.now());
		expect(mintedAt('01k5zq7m3v8r4t6w9x2y5b7c1d')).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
	});

	it('is null for an id that is not a ULID', () => {
		expect(mintedAt('n1')).toBeNull();
		expect(mintedAt('01k5zq7m3u8r4t6w9x2y5b7c1d')).toBeNull();
	});
});

describe('unconfirmed mints', () => {
	beforeEach(() => forgetMinted(mintedIds()));

	it('remembers an id until the server confirms it', () => {
		const id = newNoteId();
		expect(isMinted(id)).toBe(false);
		markMinted(id);
		expect(isMinted(id)).toBe(true);
		forgetMinted(['something-else']);
		expect(isMinted(id)).toBe(true);
		forgetMinted([id]);
		expect(isMinted(id)).toBe(false);
	});

	it('lists every id still in flight', () => {
		const a = newNoteId();
		const b = newNoteId();
		markMinted(a);
		markMinted(a);
		markMinted(b);
		expect(mintedIds().sort()).toEqual([a, b].sort());
	});
});
