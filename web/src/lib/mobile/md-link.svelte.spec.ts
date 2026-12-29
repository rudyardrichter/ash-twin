import '$lib/styles/tokens.css';
import '$lib/styles/base.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';

import Md from './Md.svelte';

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

let n = 0;

function render(body: string, width = '160px') {
	target = document.createElement('div');
	target.style.width = width;
	document.body.append(target);
	app = mount(Md, { target, props: { id: `link-${++n}`, body, onlink: () => {} } });
	flushSync();
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	prefs.set('justify', 'off');
});

describe('Md wikilinks', () => {
	// a KP layout splits a link into one button per line, so only a ragged
	// render wraps one button
	it('flows a wrapped link flush left, not centered in its own box', () => {
		prefs.set('justify', 'off');
		render('see [[a wikilink title long enough to wrap twice over]] here');
		const link = target!.querySelector<HTMLElement>('.link')!;
		const r = document.createRange();
		r.selectNodeContents(link);
		const lines = [...r.getClientRects()];
		expect(lines.length).toBeGreaterThan(1);
		const lefts = lines.map((l) => Math.round(l.left));
		expect(new Set(lefts).size).toBe(1);
	});
});

describe('Md ordered lists', () => {
	it('shows an ordered marker as typed', () => {
		render('1) paren\n02. padded');
		const marks = [...target!.querySelectorAll('.ordmark')].map((m) => m.textContent);
		expect(marks).toEqual(['1)', '02.']);
	});

	it('counts nested levels 1, a, i, then 1 again', () => {
		render('1. a\n  2) b\n    3. c\n      4. d');
		const marks = [...target!.querySelectorAll('.ordmark')].map((m) => m.textContent);
		expect(marks).toEqual(['1.', 'b)', 'iii.', '4.']);
	});
});
