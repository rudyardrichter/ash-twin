import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { notice } from '$lib/app/notice.svelte';
import { notes } from '$lib/notes/store.svelte';

import Layout from './+layout.svelte';

vi.mock('$app/state', () => ({
	page: { params: {}, state: {}, url: new URL('http://localhost/m') }
}));
vi.mock('$app/navigation', () => ({
	afterNavigate: () => {},
	goto: vi.fn(),
	pushState: vi.fn(),
	replaceState: vi.fn()
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$lib/app/mobile-editor-chunk', () => ({ warmMobileEditor: () => {} }));
vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	docSynced: () => false,
	warmDocs: () => {}
}));
vi.mock('$lib/notes/undelivered', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/undelivered')>()),
	holdUndelivered: async () => {},
	holdUnsynced: () => () => {}
}));

const children = createRawSnippet(() => ({ render: () => '<p></p>' }));
let comp: ReturnType<typeof mount> | null = null;

function shell() {
	notes.loaded = true;
	const refresh = vi.spyOn(notes, 'refresh').mockResolvedValue();
	comp = mount(Layout, { target: document.body, props: { children } });
	flushSync();
	return refresh;
}

afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	notes.loaded = false;
	notes.cached = false;
	vi.restoreAllMocks();
});

describe('the mobile shell coming back online', () => {
	it('fetches the corpus again when it is the offline copy', () => {
		const refresh = shell();
		notes.cached = true;
		window.dispatchEvent(new Event('online'));
		expect(refresh).toHaveBeenCalledOnce();
	});

	it('fetches nothing when the corpus came from the server', () => {
		const refresh = shell();
		window.dispatchEvent(new Event('online'));
		expect(refresh).not.toHaveBeenCalled();
	});
});

it('shows a message on each page, and not over a line that stays', async () => {
	const error = createRawSnippet(() => ({ render: () => '<div class="floaterr">no</div>' }));
	comp = mount(Layout, { target: document.body, props: { children: error } });
	notice.flash('Report sent.');
	flushSync();
	const [line, chip] = ['.floaterr', '.notice'].map((c) =>
		document.querySelector(`main ${c}`)!.getBoundingClientRect()
	);
	expect(chip!.height).toBeGreaterThan(0);
	expect(chip!.top).toBeGreaterThanOrEqual(line!.bottom);
	notice.clear();
});
