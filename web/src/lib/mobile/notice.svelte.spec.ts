import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';

import { notice } from '$lib/app/notice.svelte';
import BottomSheet from '$lib/components/BottomSheet.svelte';
import '$lib/styles/tokens.css';

import Notice from './Notice.svelte';

let shown: Record<string, unknown> | null = null;
let sheet: Record<string, unknown> | null = null;

afterEach(() => {
	if (shown) void unmount(shown);
	if (sheet) void unmount(sheet);
	shown = sheet = null;
	notice.clear();
	document.body.replaceChildren();
});

it('floats over the page foot without taking room or taps', () => {
	const main = document.createElement('main');
	main.style.cssText = 'position: relative; height: 400px; display: flex; flex-direction: column';
	const filler = document.createElement('p');
	filler.style.cssText = 'flex: 1; margin: 0';
	main.append(filler);
	document.body.append(main);
	shown = mount(Notice, { target: main });
	flushSync();
	expect(main.querySelector('[role=status]')).toBeNull();

	notice.flash('{title} was deleted.', 'Tidepools');
	flushSync();
	const chip = main.querySelector<HTMLElement>('[role=status]')!;
	expect(chip.textContent).toBe('Tidepools was deleted.');
	const style = getComputedStyle(chip);
	expect(style.position).toBe('absolute');
	expect(style.pointerEvents).toBe('none');
	expect(filler.getBoundingClientRect().height).toBe(400);
	expect(chip.getBoundingClientRect().bottom).toBeLessThan(main.getBoundingClientRect().bottom);

	notice.clear();
	flushSync();
	expect(main.querySelector('[role=status]')).toBeNull();
});

it('stands on an open sheet’s top edge, clear of its fields', async () => {
	const main = document.createElement('main');
	main.style.cssText = 'position: fixed; inset: 0';
	document.body.append(main);
	const props = $state({
		open: true,
		children: createRawSnippet(() => ({
			render: () => `<div style="height: 300px"><input type="text" /></div>`
		}))
	});
	sheet = mount(BottomSheet, { target: main, props });
	shown = mount(Notice, { target: main });
	flushSync();
	const section = main.querySelector<HTMLElement>('section.sheet')!;
	await vi.waitUntil(() => Math.abs(section.getBoundingClientRect().bottom - innerHeight) < 1);

	notice.flash("couldn't save tags");
	flushSync();
	const chip = main.querySelector<HTMLElement>('[role=status]')!;
	await vi.waitUntil(
		() => chip.getBoundingClientRect().bottom <= section.getBoundingClientRect().top
	);
	expect(chip.getBoundingClientRect().bottom).toBeGreaterThan(
		section.getBoundingClientRect().top - 40
	);

	props.open = false;
	flushSync();
	await vi.waitUntil(() => getComputedStyle(chip).position === 'absolute', { timeout: 3000 });
	expect(chip.getBoundingClientRect().bottom).toBeLessThan(innerHeight);
});
