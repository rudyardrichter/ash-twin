import { flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';

import { ApiError } from '$lib/api/client';
import { notice } from '$lib/app/notice.svelte';
import { sync } from '$lib/notes/docs-chunk';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import { storeTags } from '$lib/notes/unsynced';

import Modeline from './Modeline.svelte';

afterEach(() => {
	sync.offline = false;
	storeTags('w', null);
	notes.all = [];
	notice.clear();
	vi.restoreAllMocks();
	document.body.replaceChildren();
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
	const shown = mount(Modeline, { target: document.body });
	saves.setTags('w', ['moss']);
	await saves.drain();
	flushSync();
	expect(document.querySelector('.tag.offline')?.textContent).toBe('offline');
	expect(notice.text).toBeNull();

	void unmount(shown);
	saves.setTags('w', ['fern']);
	await saves.drain();
	expect(notice.text).toBe("couldn't save tags");
});
