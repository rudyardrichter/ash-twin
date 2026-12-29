import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { color } from '$lib/app/color.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import PinnedSheet from './PinnedSheet.svelte';

vi.mock('$app/state', () => ({
	page: { url: new URL('http://localhost/m/notes'), state: {} }
}));

const note = (id: string, tags: string[]): Note => ({
	id,
	title: id,
	body: '',
	tags,
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
});

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	notes.all = [];
	color.pins = [];
});

describe('the pinned sheet', () => {
	it('counts every row, everything included', () => {
		notes.all = [note('a', []), note('b', ['moss']), note('c', ['moss', 'fern'])];
		color.pins = ['tag:fern'];
		target = document.createElement('div');
		document.body.append(target);
		mounted = mount(PinnedSheet, { target, props: { open: true } });
		flushSync();
		const rows = [...target.querySelectorAll('.pinned :is(a, button)')].map((r) => [
			r.querySelector('.q')!.textContent,
			r.querySelector('.count')?.textContent
		]);
		expect(rows).toEqual([
			['everything', '3'],
			['tag:fern', '1'],
			['fern', '1'],
			['moss', '2']
		]);
	});

	it("doesn't leave a dialog or a reachable row once it closes", () => {
		notes.all = [note('a', ['moss'])];
		const props = $state({ open: true });
		target = document.createElement('div');
		document.body.append(target);
		mounted = mount(PinnedSheet, { target, props });
		flushSync();
		expect(target.querySelectorAll('[role=dialog]')).toHaveLength(1);
		props.open = false;
		flushSync();
		expect(target.querySelector('[role=dialog]')).toBeNull();
		const row = target.querySelector<HTMLElement>('.pinned a')!;
		row.focus();
		expect(document.activeElement).not.toBe(row);
	});
});
