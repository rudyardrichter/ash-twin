// Without tokens.css every var(--tap-target) rule computes to nothing, and
// the geometry tests would pass against any CSS.
import '$lib/styles/tokens.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import Md from './Md.svelte';

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

const NESTED = '- [ ] parent\n  - [ ] child a\n  - [ ] child b\n- [ ] after';

// unique per render, since fold memos are module-scoped by note id
let n = 0;

function render(body: string, id = `note-${++n}`) {
	const props = $state({ id, body, onlink: () => {}, ontoggle: () => {} });
	target = document.createElement('div');
	// elementFromPoint returns null outside the viewport; the first row requires
	// room above it, and the checkbox hangs left of its row
	target.style.padding = '40px 16px';
	document.body.append(target);
	app = mount(Md, { target, props });
	flushSync();
	return props;
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
});

function foldFirst() {
	(target!.querySelector('.fold') as HTMLButtonElement).click();
	flushSync();
}

describe('Md fold state across body changes', () => {
	it('renders nested items unfolded by default; the chip folds them away', () => {
		render(NESTED);
		expect(target!.textContent).toContain('child a');
		foldFirst();
		expect(target!.textContent).not.toContain('child a');
	});

	it('a shut fold survives a checkbox toggle (same-length rewrite of its line)', () => {
		const props = render(NESTED);
		foldFirst();
		props.body = '- [x] parent\n  - [ ] child a\n  - [ ] child b\n- [ ] after';
		flushSync();
		expect(target!.textContent).not.toContain('child a');
		expect(target!.querySelectorAll('.cb.checked')).toHaveLength(1);
	});

	it('a shut fold survives an extension of the body', () => {
		const props = render(NESTED);
		foldFirst();
		props.body = NESTED + '\n\nnew paragraph';
		flushSync();
		expect(target!.textContent).not.toContain('child a');
	});

	it('a shut fold follows its item when lines are inserted above', () => {
		const props = render(NESTED);
		foldFirst();
		props.body = '- plain\n' + NESTED;
		flushSync();
		expect(target!.textContent).not.toContain('child a');
	});

	it('a shut fold survives unmount and remount with an edited body', () => {
		const id = `roundtrip-${++n}`;
		render(NESTED, id);
		foldFirst();
		if (app) void unmount(app);
		app = null;
		target?.remove();
		render('- plain\n' + NESTED, id);
		expect(target!.textContent).not.toContain('child a');
		expect(target!.textContent).toContain('plain');
	});

	// navigation reuses the component with a new id
	it('a fold shut on one note does not bleed onto another with the same body', () => {
		const props = render(NESTED, `bleed-a-${++n}`);
		const other = `bleed-b-${n}`;
		foldFirst();
		expect(target!.textContent).not.toContain('child a');
		props.id = other;
		flushSync();
		expect(target!.textContent).toContain('child a');
		props.id = `bleed-a-${n}`;
		flushSync();
		expect(target!.textContent).not.toContain('child a');
	});

	it('stays shut when its own line is rewritten by a resizing edit', () => {
		const props = render(NESTED);
		foldFirst();
		props.body = '- [ ] renamed\n  - [ ] child a\n  - [ ] child b\n- [ ] after\nextra';
		flushSync();
		expect(target!.textContent).not.toContain('child a');
	});
});

describe('fold chip count', () => {
	const chip = () => target!.querySelector('.fold') as HTMLButtonElement;

	it('shows checked over total, counting tasks nested under a plain bullet', () => {
		render('- [ ] parent\n  - [x] child a\n  - group\n    - [ ] child b');
		expect(chip().textContent).toBe('1/2');
	});

	it('shows the plain descendant count when the fold holds no task', () => {
		render('- parent\n  - child a\n    - grandchild');
		expect(chip().textContent).toBe('2');
		expect(chip().classList).not.toContain('alldone');
	});

	it('marks a finished checklist and unmarks it when an item reopens', () => {
		const props = render('- [ ] parent\n  - [x] child a\n  - [x] child b');
		expect(chip().textContent).toBe('2/2');
		expect(chip().classList).toContain('alldone');
		props.body = '- [ ] parent\n  - [x] child a\n  - [ ] child b';
		flushSync();
		expect(chip().textContent).toBe('1/2');
		expect(chip().classList).not.toContain('alldone');
	});

	// voice control addresses a button by the text it shows
	it('names itself with the face it shows', () => {
		render('- [ ] parent\n  - [x] child a\n  - [ ] child b');
		expect(chip().getAttribute('aria-label')).toBe('fold 1/2 tasks done');
		chip().click();
		flushSync();
		expect(chip().getAttribute('aria-label')).toBe('unfold 1/2 tasks done');
	});
});

describe('task row hit boxes', () => {
	it('the fold chip covers its row and a 6px halo, not the rows beyond', () => {
		render(NESTED);
		const fold = target!.querySelector('.fold')!;
		expect(fold.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
		const row = fold.closest('.row')!.getBoundingClientRect();
		const x = row.right - 10;
		expect(document.elementFromPoint(x, row.top + row.height / 2)).toBe(fold);
		expect(document.elementFromPoint(x, row.top - 3)).toBe(fold);
		expect(document.elementFromPoint(x, row.bottom + 3)).toBe(fold);
		expect(document.elementFromPoint(x, row.top - 10)).not.toBe(fold);
		expect(document.elementFromPoint(x, row.bottom + 10)).not.toBe(fold);
	});

	it('the chip keeps one color open or closed', () => {
		render(NESTED);
		const fold = target!.querySelector('.fold') as HTMLButtonElement;
		const openColor = getComputedStyle(fold).color;
		fold.click();
		flushSync();
		expect(getComputedStyle(fold).color).toBe(openColor);
	});

	it('the checkbox halo widens the box but stays off the rows above and below', () => {
		render(NESTED);
		for (const cb of [...target!.querySelectorAll('.cb')].slice(0, 2)) {
			const r = cb.getBoundingClientRect();
			const cx = r.left + r.width / 2;
			const cy = r.top + r.height / 2;
			expect(document.elementFromPoint(cx, cy)).toBe(cb);
			expect(document.elementFromPoint(r.left - 10, cy)).toBe(cb);
			expect(document.elementFromPoint(cx, r.top - 12)).not.toBe(cb);
			expect(document.elementFromPoint(cx, r.bottom + 12)).not.toBe(cb);
		}
	});

	it('the halo stops at the text it labels', () => {
		render(NESTED);
		const cb = target!.querySelector('.cb')!;
		// the justifier's probes have the class too, and one of them is the first
		// `.text` in the document
		const text = cb.closest('.row')!.querySelector(':scope > .text')!;
		const r = text.getBoundingClientRect();
		expect(document.elementFromPoint(r.left + 2, r.top + r.height / 2)).not.toBe(cb);
	});

	it('a wrapped task keeps its box on the first line', () => {
		render('- [ ] ' + 'a task whose text is long enough to wrap several times '.repeat(4));
		const cb = target!.querySelector('.cb')!;
		const row = cb.closest('.row')!.getBoundingClientRect();
		const box = cb.getBoundingClientRect();
		expect(row.height).toBeGreaterThan(box.height * 2);
		expect(box.top - row.top).toBeLessThan(box.height);
	});
});
