import '$lib/styles/tokens.css';
import '$lib/styles/kp.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';

import Md from './Md.svelte';

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

// unique per render, since fold memos are module-scoped by note id
let n = 0;

const LONG =
	'typography is the art of arranging letters beautifully and legibly on a page that is narrow';

function render(body: string, width = '260px') {
	target = document.createElement('div');
	target.style.width = width;
	document.body.append(target);
	app = mount(Md, { target, props: { id: `justify-${++n}`, body, onlink: () => {} } });
	flushSync();
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	prefs.set('justify', 'off');
});

const rows = () => [...target!.querySelectorAll<HTMLElement>('li > .row > .text')];

/** Width of a line's rendered text; the line's span fills the row. */
function inkWidth(line: Element): number {
	const r = document.createRange();
	r.selectNodeContents(line);
	return r.getBoundingClientRect().width;
}

/** Width of the hyphen a soft break draws, in `row`'s face. A range over the
    line misses it, since it's CSS content. */
function drawnHyphen(row: HTMLElement): number {
	const s = document.createElement('span');
	s.textContent = '-';
	row.append(s);
	const w = s.getBoundingClientRect().width;
	s.remove();
	return w;
}

function expectFlush(row: HTMLElement) {
	const lines = [...row.querySelectorAll('.kp-line')];
	expect(lines.length).toBeGreaterThan(1);
	for (const [i, line] of lines.entries()) {
		const drawn = line.getAttribute('data-hyphen') === 'soft' ? drawnHyphen(row) : 0;
		const short = row.clientWidth - inkWidth(line) - drawn;
		expect(short).toBeGreaterThan(-1);
		if (i < lines.length - 1) expect(short).toBeLessThan(2);
	}
}

/** Rows only get lines once their width is measured. */
async function justified(body: string, pref: 'kp' | 'kp-hyphen' = 'kp', width?: string) {
	prefs.set('justify', pref);
	render(body, width);
	await vi.waitFor(() => expect(target!.querySelector('.text .kp-line')).not.toBeNull());
	return rows();
}

describe('justified list items', () => {
	it('leaves items ragged while the pref is off', () => {
		prefs.set('justify', 'off');
		render(`- ${LONG}`);
		expect(target!.querySelector('.kp-line')).toBeNull();
		expect(rows()[0]?.hasAttribute('data-kp')).toBe(false);
	});

	it('breaks a bullet item flush to its own row', async () => {
		const row = (await justified(`- ${LONG}`))[0]!;
		expect(row.hasAttribute('data-kp')).toBe(true);
		expectFlush(row);
	});

	it('breaks a nested item to the narrower measure its indent leaves', async () => {
		const list = await justified(`- ${LONG}\n  - ${LONG}\n- ${LONG}`);
		const nested = list[1]!;
		const plain = list[2]!;
		expect(nested.clientWidth).toBeLessThan(plain.clientWidth);
		expectFlush(nested);
	});

	it('leaves a task row the measure a bullet row gets', async () => {
		const list = await justified(`- ${LONG}\n- [ ] ${LONG}`);
		const plain = list[0]!;
		const task = list[1]!;
		expect(task.clientWidth).toBe(plain.clientWidth);
		expectFlush(task);
	});

	it('breaks a folding parent to the measure its chip leaves', async () => {
		const list = await justified(`- ${LONG}\n  - child\n- ${LONG}`);
		const parent = list[0]!;
		const plain = list[2]!;
		expect(parent.clientWidth).toBeLessThan(plain.clientWidth);
		expectFlush(parent);
	});

	it('leaves an ordered row the measure a bullet row gets', async () => {
		const list = await justified(`- ${LONG}\n\n1. ${LONG}`);
		const bullet = list[0]!;
		const ord = list[1]!;
		expect(ord.clientWidth).toBe(bullet.clientWidth);
		expectFlush(ord);
	});

	it('keeps a shut row justified, off the italic face it is set in', async () => {
		const parent = (await justified(`- ${LONG}\n  - child`))[0]!;
		target!.querySelector<HTMLButtonElement>('.fold')!.click();
		flushSync();
		expect(getComputedStyle(parent).fontStyle).toBe('italic');
		expectFlush(parent);
	});

	it('hyphenates list items once the patterns land', async () => {
		await justified(`- ${LONG}`, 'kp-hyphen', '180px');
		await vi.waitFor(() =>
			expect(target!.querySelector(".text [data-hyphen='soft']")).not.toBeNull()
		);
		expectFlush(rows()[0]!);
	});
});
