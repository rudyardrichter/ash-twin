import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakePeer } from './fake-peers';
import { addInkSurface, DRY_MS, strength, watchInk } from './ink';

let cleanup: (() => void)[] = [];

afterEach(() => {
	for (const f of cleanup) f();
	cleanup = [];
});

function shown(body: string, live = () => true, color = 'rgb(20, 20, 20)') {
	const ydoc = new Y.Doc();
	const text = ydoc.getText('content');
	text.insert(0, body);
	const awareness = new Awareness(ydoc);
	watchInk(text, awareness, live);
	const p = document.createElement('p');
	p.style.color = color;
	p.textContent = body;
	document.body.append(p);
	text.observe(() => (p.textContent = text.toString()));
	const surface = addInkSurface({
		text,
		ranges: (spans) =>
			spans.map(([a, b]) => {
				const r = document.createRange();
				r.setStart(p.firstChild!, a);
				r.setEnd(p.firstChild!, b);
				return r;
			})
	});
	cleanup.push(() => {
		surface.remove();
		p.remove();
		ydoc.destroy();
	});
	return { text, awareness, target: { text, awareness } };
}

function inked(): string[] {
	const out: string[] = [];
	CSS.highlights.forEach((h, name) => {
		if (name.startsWith('ash-ink-')) for (const r of h) out.push(r.toString());
	});
	return out.sort();
}

describe('drying ink', () => {
	it('shows another client’s typing in their hue, then lets it dry', async () => {
		const { target } = shown('hello world');
		const ana = fakePeer(target, { name: 'ana', color: '#ac3973' });
		ana.type(5, ' there');
		await vi.waitFor(() => expect(inked()).toEqual([' there']));
		expect([...CSS.highlights.keys()].some((k) => k.startsWith('ash-ink-ac3973-'))).toBe(true);
		await vi.waitFor(() => expect(inked()).toEqual([]), { timeout: DRY_MS + 1000 });
	});

	it('dries each range to its own text’s color', async () => {
		const plain = shown('plain words');
		const link = shown('a link', () => true, 'rgb(0, 128, 0)');
		fakePeer(plain.target, { id: 'u2', name: 'ana', color: '#ac3973' }).type(0, 'X');
		fakePeer(link.target, { id: 'u2', name: 'ana', color: '#ac3973' }).type(0, 'Y');
		await vi.waitFor(() => expect(inked()).toEqual(['X', 'Y']));
		const rules = document.adoptedStyleSheets.flatMap((s) => [...s.cssRules].map((r) => r.cssText));
		const ruleFor = (letter: string) => {
			let name = '';
			CSS.highlights.forEach((h, n) => h.forEach((r) => r.toString() === letter && (name = n)));
			return rules.find((r) => r.includes(`(${name})`)) ?? '';
		};
		expect(ruleFor('X')).toContain('rgb(20, 20, 20)');
		expect(ruleFor('Y')).toContain('rgb(0, 128, 0)');
	});

	it('leaves this client’s own typing, and a catch-up sync, as plain ink', async () => {
		let live = false;
		const { text, target } = shown('hello', () => live);
		const ana = fakePeer(target, { name: 'ana', color: '#ac3973' });
		ana.type(5, '!');
		live = true;
		text.insert(0, '> ');
		await new Promise((r) => setTimeout(r, 50));
		expect(inked()).toEqual([]);
	});

	it('inks nobody the awareness map does not name', async () => {
		const { target } = shown('hello');
		const ana = fakePeer(target, { name: 'ana', color: '#ac3973' });
		ana.leave();
		const ghost = fakePeer(target, { name: 'ghost', color: 'electric' });
		ghost.type(0, 'boo ');
		await new Promise((r) => setTimeout(r, 50));
		expect(inked()).toEqual([]);
	});
});

describe('strength', () => {
	it('holds full, fades to nothing by DRY_MS, and steps once under reduced motion', () => {
		expect(strength(0, false)).toBe(100);
		expect(strength(0.3 * DRY_MS, false)).toBe(100);
		expect(strength(0.7 * DRY_MS, false)).toBeLessThan(100);
		expect(strength(DRY_MS, false)).toBe(0);
		expect(strength(0.9 * DRY_MS, true)).toBe(100);
	});
});
