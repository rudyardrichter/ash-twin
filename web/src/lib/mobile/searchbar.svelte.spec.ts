import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { search } from '$lib/mobile/search.svelte';
import { notes } from '$lib/notes/store.svelte';

import SearchBar from '$lib/mobile/SearchBar.svelte';

// Real keystrokes, not synthetic input events. The failure is between the
// value's update and the effects' flush, and a hand-set caret hides it.

vi.mock('$app/navigation', () => ({
	afterNavigate: () => {},
	pushState: () => {},
	replaceState: () => {}
}));
vi.mock('$app/state', () => ({ page: { url: new URL('http://phone/m/notes') } }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

function open(): HTMLInputElement {
	notes.all = [];
	notes.loaded = true;
	search.show();
	target = document.createElement('div');
	document.body.append(target);
	app = mount(SearchBar, { target });
	flushSync();
	const input = target.querySelector('input')!;
	input.focus();
	return input;
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	search.hide();
});

describe('the search input', () => {
	it('keeps typed characters in the order they were typed', async () => {
		const input = open();
		await userEvent.keyboard('tag:bo');
		expect(input.value).toBe('tag:bo');
		expect(search.q).toBe('tag:bo');
		expect(input.selectionStart).toBe(6);
		expect(search.partial).toBe('bo');
	});

	it('lets a selection stand, so select-all and retype replaces the query', async () => {
		const input = open();
		await userEvent.keyboard('piranesi');
		input.setSelectionRange(0, input.value.length);
		await userEvent.keyboard('x');
		expect(input.value).toBe('x');
	});

	it('takes the caret back from a chip write, and types on from there', async () => {
		const input = open();
		await userEvent.keyboard('tag:bo');
		search.tapTag('botc');
		flushSync();
		expect(input.value).toBe('tag:botc ');
		expect(input.selectionStart).toBe(9);
		await userEvent.keyboard('x');
		expect(input.value).toBe('tag:botc x');
	});

	it('never sentence-cases what is typed into it', () => {
		const input = open();
		expect(input.getAttribute('autocapitalize')).toBe('none');
		expect(input.getAttribute('autocorrect')).toBe('off');
		expect(input.spellcheck).toBe(false);
	});
});
