import { flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';

import { ApiError } from '$lib/api/client';
import { notice } from '$lib/app/notice.svelte';
import { sync } from '$lib/notes/docs-shared.svelte';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import { storeTags } from '$lib/notes/unsynced';

import OfflineStrip from './OfflineStrip.svelte';

let target: HTMLElement | null = null;
let strip: Record<string, unknown> | null = null;

function show(): HTMLElement {
	target = document.createElement('div');
	document.body.append(target);
	strip = mount(OfflineStrip, { target });
	flushSync();
	return target;
}

afterEach(() => {
	if (strip) void unmount(strip);
	strip = null;
	target?.remove();
	target = null;
	sync.offline = false;
	storeTags('w', null);
	notes.all = [];
	notice.clear();
	vi.restoreAllMocks();
});

it('only reads "offline" while the docs are offline', () => {
	const shown = show();
	expect(shown.querySelector('[role="status"]')).toBeNull();

	sync.offline = true;
	flushSync();
	expect(shown.querySelector('[role="status"]')?.textContent?.trim()).toBe('offline');

	sync.offline = false;
	flushSync();
	expect(shown.querySelector('[role="status"]')).toBeNull();
});

it('keeps a failed save unsaid while it shows offline', async () => {
	notes.all = [
		{
			id: 'w',
			title: 'Walnut',
			body: '',
			tags: [],
			created_at: '2026-01-01T00:00:00Z',
			updated_at: '2026-01-01T00:00:00Z'
		}
	];
	vi.spyOn(notes, 'update').mockRejectedValue(new ApiError(500, 'internal'));
	sync.offline = true;
	const shown = show();
	saves.setTags('w', ['moss']);
	await saves.drain();
	flushSync();
	expect(shown.querySelector('[role="status"]')?.textContent?.trim()).toBe('offline');
	expect(notice.text).toBeNull();

	void unmount(strip!);
	strip = null;
	saves.setTags('w', ['fern']);
	await saves.drain();
	expect(notice.text).toBe("couldn't save tags");
});
