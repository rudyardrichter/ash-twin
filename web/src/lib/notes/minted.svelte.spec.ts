import { beforeEach, describe, expect, it } from 'vitest';

import { WIPE_PENDING } from '$lib/auth/session.svelte';

import { forgetMinted, isMinted, markMinted, mintedPrivate, newNoteId } from './minted';

const KEY = 'ashtwin:minted';
const PRIVATE = `${KEY}:private`;
let id = '';

const told = (key: string, newValue: string | null) =>
	window.dispatchEvent(new StorageEvent('storage', { key, newValue }));

function elsewhere(list: string, there: boolean): void {
	const key = `${list}/${id}`;
	if (there) localStorage.setItem(key, '');
	else localStorage.removeItem(key);
	told(key, there ? '' : null);
}

const stored = (list: string) => localStorage.getItem(`${list}/${id}`) !== null;

beforeEach(() => {
	id = newNoteId();
});

describe('an id that another tab forgets', () => {
	it('stays minted in the page that minted it, each time', () => {
		markMinted(id);
		elsewhere(KEY, false);
		expect(isMinted(id)).toBe(true);
		expect(stored(KEY)).toBe(true);
		elsewhere(KEY, false);
		expect(isMinted(id)).toBe(true);
		forgetMinted([id]);
	});

	it('is forgotten in a page that did not mint it', () => {
		elsewhere(KEY, true);
		expect(isMinted(id)).toBe(true);
		elsewhere(KEY, false);
		expect(isMinted(id)).toBe(false);
	});

	it('is forgotten once the page that minted it forgot it', () => {
		markMinted(id);
		forgetMinted([id]);
		elsewhere(KEY, true);
		elsewhere(KEY, false);
		expect(isMinted(id)).toBe(false);
	});

	it('is forgotten when the events of its removal come after the wipe of another tab is in storage', () => {
		markMinted(id, true);
		localStorage.setItem(WIPE_PENDING, '1');
		try {
			elsewhere(KEY, false);
			elsewhere(PRIVATE, false);
		} finally {
			localStorage.removeItem(WIPE_PENDING);
		}
		expect(isMinted(id)).toBe(false);
		expect([stored(KEY), stored(PRIVATE)]).toEqual([false, false]);
	});

	it('is forgotten when another tab wipes the device, as a sign-out does', () => {
		markMinted(id, true);
		// Other spec files of this run share the list, so this wipe only removes this id.
		told(WIPE_PENDING, '1');
		elsewhere(KEY, false);
		elsewhere(PRIVATE, false);
		expect(isMinted(id)).toBe(false);
		expect([stored(KEY), stored(PRIVATE)]).toEqual([false, false]);
	});
});

describe('the private mark of a minted id', () => {
	it('is read from storage, before the event of the tab that wrote it', () => {
		localStorage.setItem(`${PRIVATE}/${id}`, '');
		expect(mintedPrivate(id)).toBe(true);
		localStorage.removeItem(`${PRIVATE}/${id}`);
		expect(mintedPrivate(id)).toBe(false);
	});

	it('stays in the page that minted the id when another tab drops it', () => {
		markMinted(id, true);
		elsewhere(PRIVATE, false);
		expect(stored(PRIVATE)).toBe(true);
		expect(mintedPrivate(id)).toBe(true);
		forgetMinted([id]);
		expect(stored(PRIVATE)).toBe(false);
		expect(isMinted(id)).toBe(false);
	});

	it('goes back with the id when another tab forgets both, in the order it removes them', () => {
		markMinted(id, true);
		elsewhere(KEY, false);
		elsewhere(PRIVATE, false);
		expect(isMinted(id)).toBe(true);
		expect([stored(KEY), stored(PRIVATE)]).toEqual([true, true]);
		forgetMinted([id]);
	});
});
