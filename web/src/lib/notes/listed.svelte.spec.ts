import { beforeEach, describe, expect, it } from 'vitest';

import { WIPE_PENDING } from '$lib/auth/session.svelte';

import { enlist, listed, unlist } from './listed';

let n = 0;
let id = '';
let name = '';

/** A test build gives the list of each spec file a key of its own. */
function keyOf(listedId: string): string {
	const found = Object.keys(localStorage).find(
		(k) => k.startsWith('ashtwin:encrypted') && k.endsWith(`/${listedId}`)
	);
	if (found === undefined) throw new Error('the id is in no list');
	return found.slice(0, -listedId.length - 1);
}

const told = (key: string, newValue: string | null) =>
	window.dispatchEvent(new StorageEvent('storage', { key, newValue }));

function elsewhere(listedId: string, there: boolean): void {
	const key = `${name}/${listedId}`;
	if (there) localStorage.setItem(key, '');
	else localStorage.removeItem(key);
	told(key, there ? '' : null);
}

function wipedElsewhere(): void {
	told(WIPE_PENDING, '1');
	for (const key of Object.keys(localStorage).filter((k) => k.startsWith(`${name}/`))) {
		localStorage.removeItem(key);
		told(key, null);
	}
}

const stored = () => localStorage.getItem(`${name}/${id}`) !== null;

beforeEach(() => {
	id = `listed-${Date.now()}-${n++}`;
	enlist(`${id}-key`);
	name = keyOf(`${id}-key`);
});

describe('an id that another tab takes out of the list', () => {
	it('goes back once when this tab listed it', () => {
		enlist(id);
		elsewhere(id, false);
		expect(listed(id)).toBe(true);
		expect(stored()).toBe(true);
		elsewhere(id, false);
		expect(listed(id)).toBe(false);
	});

	it('goes back again after this tab lists it again', () => {
		enlist(id);
		elsewhere(id, false);
		elsewhere(id, false);
		enlist(id);
		elsewhere(id, false);
		expect(listed(id)).toBe(true);
	});

	it('stays out when the other tab listed it', () => {
		elsewhere(id, true);
		expect(listed(id)).toBe(true);
		elsewhere(id, false);
		expect(listed(id)).toBe(false);
	});

	it('stays out after this tab took it out itself', () => {
		enlist(id);
		unlist(id);
		elsewhere(id, true);
		elsewhere(id, false);
		expect(listed(id)).toBe(false);
	});

	it('stays out when the event of its removal comes after the wipe of another tab is in storage', () => {
		enlist(id);
		localStorage.setItem(WIPE_PENDING, '1');
		try {
			elsewhere(id, false);
		} finally {
			localStorage.removeItem(WIPE_PENDING);
		}
		expect(listed(id)).toBe(false);
		expect(stored()).toBe(false);
	});

	it('stays out when the other tab wipes the device, as a sign-out does', () => {
		enlist(id);
		wipedElsewhere();
		expect(listed(id)).toBe(false);
		expect(stored()).toBe(false);
		expect(Object.keys(localStorage).filter((k) => k.startsWith(`${name}/`))).toEqual([]);
	});
});
