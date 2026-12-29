import '$lib/styles/kp.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';

import Md from './Md.svelte';

type Tap = { line: number; prefix: string | undefined; lend: number | undefined };

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

// unique per render, since fold memos are module-scoped by note id
let n = 0;

function render(body: string, width?: string): Tap[] {
	const calls: Tap[] = [];
	target = document.createElement('div');
	if (width) target.style.width = width;
	document.body.append(target);
	app = mount(Md, {
		target,
		props: {
			id: `tap-${++n}`,
			body,
			onlink: () => {},
			onblocktap: (line: number, prefix?: string, lend?: number) =>
				calls.push({ line, prefix, lend })
		}
	});
	flushSync();
	return calls;
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	prefs.set('justify', 'off');
});

/** Click at the caret boundary `offset` chars into the first text node
    containing `word`. */
function tapAt(word: string, offset: number) {
	const w = document.createTreeWalker(target!, NodeFilter.SHOW_TEXT);
	for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
		const at = t.data.indexOf(word);
		if (at === -1) continue;
		const r = document.createRange();
		r.setStart(t, at + offset);
		r.collapse(true);
		const rect = r.getBoundingClientRect();
		t.parentElement!.dispatchEvent(
			new MouseEvent('click', {
				bubbles: true,
				clientX: rect.left,
				clientY: rect.top + rect.height / 2
			})
		);
		return;
	}
	throw new Error(`no text node contains ${word}`);
}

describe('Md tap-to-caret prefix', () => {
	it('excludes the template indentation from a bullet item prefix', () => {
		const calls = render('para one here\n\n- milk run\n- second item');
		tapAt('milk', 2);
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(call.line).toBe(2);
		expect(call.lend).toBe(2);
		expect(call.prefix).toBe('mi');
	});

	it('excludes the ordinal marker and its whitespace', () => {
		const calls = render('1. ordered item\n2. next item');
		tapAt('ordered', 3);
		expect(calls[0]).toEqual({ line: 0, prefix: 'ord', lend: 0 });
	});

	it('excludes the footnote definition label', () => {
		const calls = render('[^1]: alpha beta\n[^2]: gamma delta');
		tapAt('alpha', 3);
		expect(calls[0]).toEqual({ line: 0, prefix: 'alp', lend: 0 });
	});

	it('excludes the checkbox from a task item prefix', () => {
		const calls = render('- [ ] golf hotel');
		tapAt('golf', 4);
		expect(calls[0]).toEqual({ line: 0, prefix: 'golf', lend: 0 });
	});

	it('reports a multi-line paragraph span and a mid-paragraph position', () => {
		const calls = render('one two\nthree four');
		tapAt('three', 0);
		const call = calls[0]!;
		expect(call.line).toBe(0);
		expect(call.lend).toBe(1);
		// the two source lines render as one joined text
		expect(call.prefix).toBe('one two ');
	});

	it('counts the space a KP line break consumed', async () => {
		const src = 'typography is the art of arranging letters beautifully and legibly here';
		prefs.set('justify', 'kp');
		const calls = render(src, '200px');
		let second: Element | null = null;
		await vi.waitFor(() => {
			second = target!.querySelector('.kp-line + .kp-line');
			expect(second).not.toBeNull();
		});
		expect(target!.querySelector("[data-hyphen='soft']")).toBeNull();
		const resumed = second!.textContent!;
		tapAt(resumed.slice(0, 4), 2);
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(src.startsWith(call.prefix!)).toBe(true);
		expect(call.prefix!).toContain(' ');
		expect(call.prefix!.length).toBeGreaterThan(
			target!.querySelector('.kp-line')!.textContent!.length
		);
	});

	it('counts a KP line break inside a list item', async () => {
		const src = 'typography is the art of arranging letters beautifully and legibly here';
		prefs.set('justify', 'kp');
		const calls = render(`- ${src}`, '200px');
		let second: Element | null = null;
		await vi.waitFor(() => {
			second = target!.querySelector('.text .kp-line + .kp-line');
			expect(second).not.toBeNull();
		});
		tapAt(second!.textContent!.slice(0, 4), 2);
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(src.startsWith(call.prefix!)).toBe(true);
		expect(call.prefix!).toContain(' ');
	});

	it('counts a hyphenated KP break as no character at all', async () => {
		const src = 'typography is the art of arranging letters beautifully and legibly here';
		prefs.set('justify', 'kp-hyphen');
		const calls = render(src, '200px');
		let soft: HTMLElement | null = null;
		await vi.waitFor(() => {
			soft = target!.querySelector("[data-hyphen='soft']");
			expect(soft).not.toBeNull();
		});
		const resumed = soft!.nextElementSibling!.textContent!;
		tapAt(resumed.slice(0, 4), 2);
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(src.startsWith(call.prefix!)).toBe(true);
		expect(call.prefix!.length).toBeGreaterThan(soft!.textContent!.length);
	});
});
