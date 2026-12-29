import '$lib/styles/tokens.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import { PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';

import Md from './Md.svelte';

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	prefs.set('bullets', PREF_DEFAULTS.bullets);
});

describe('the mark of a list item on the phone', () => {
	it('is the one that Bullets names, and a numbered or task item has none', () => {
		target = document.createElement('div');
		document.body.append(target);
		const body = '- plain\n- [ ] task\n\n1. numbered';
		app = mount(Md, {
			target,
			props: { id: 'bullets', body, onlink: () => {}, ontoggle: () => {} }
		});
		flushSync();
		const [plain, task, numbered] = [...target.querySelectorAll('li')];
		const mark = (li: Element) => getComputedStyle(li, '::before').content;
		prefs.set('bullets', 'dot');
		expect(mark(plain!)).toBe('"·"');
		prefs.set('bullets', 'dash');
		expect(mark(plain!)).toBe('"–"');
		expect(mark(task!)).toBe('none');
		expect(mark(numbered!)).toBe('none');
	});
});
