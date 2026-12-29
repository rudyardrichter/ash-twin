import { afterEach, describe, expect, it } from 'vitest';

import { halfPage, middleStop, visibleStops } from './screen';

const STOP_H = 20;
const VIEW_H = 100;

let root: HTMLElement | null = null;

function mount(n: number, tallStop?: number) {
	root = document.createElement('div');
	root.className = 'pane focused';
	const body = document.createElement('div');
	body.className = 'body';
	body.style.cssText = `height:${VIEW_H}px;overflow-y:auto`;
	for (let i = 0; i < n; i++) {
		const el = document.createElement('div');
		el.dataset.stop = String(i);
		el.style.cssText = `height:${tallStop ?? STOP_H}px;margin:0`;
		body.append(el);
	}
	root.append(body);
	document.body.append(root);
	return body;
}

afterEach(() => {
	root?.remove();
	root = null;
});

describe('visibleStops', () => {
	it('names the first and last stop wholly on screen', () => {
		mount(12);
		expect(visibleStops()).toEqual({ first: 0, last: 4 });
	});

	it('follows the scroll, and never counts a stop cut off by the pane edge', () => {
		const body = mount(12);
		body.scrollTop = 30;
		expect(visibleStops()).toEqual({ first: 2, last: 5 });
	});

	it('falls back to the overlapping stops when none fits whole', () => {
		mount(1, 300);
		expect(visibleStops()).toEqual({ first: 0, last: 0 });
	});

	it('is null with no pane to measure', () => {
		expect(visibleStops()).toBeNull();
	});
});

describe('middleStop (M)', () => {
	it('takes the middle visible stop', () => {
		mount(12);
		expect(middleStop()).toBe(2);
	});

	it('measures the window where it is, not where it started', () => {
		const body = mount(12);
		body.scrollTop = 60;
		expect(middleStop()).toBe(5);
	});

	it('is null with no pane to measure', () => {
		expect(middleStop()).toBeNull();
	});
});

describe('halfPage (^D/^U)', () => {
	it('moves half a viewport down and scrolls the same distance', () => {
		mount(12);
		expect(halfPage(1, 0)).toEqual({ stop: 2, scrollBy: 40 });
	});

	it('moves up by the same rule', () => {
		mount(12);
		expect(halfPage(-1, 6)).toEqual({ stop: 4, scrollBy: -40 });
	});

	it('travels the same distance up as down when the goal splits two stops', () => {
		mount(12);
		const down = halfPage(1, 4)!;
		const up = halfPage(-1, 4)!;
		expect(down.scrollBy).toBe(-up.scrollBy);
		expect(down.stop - 4).toBe(4 - up.stop);
	});

	it('keeps the cursor on its screen row: the scroll matches the move', () => {
		const body = mount(12);
		const to = halfPage(1, 0)!;
		const before = body.querySelector<HTMLElement>('[data-stop="0"]')!.getBoundingClientRect().top;
		body.scrollTop += to.scrollBy;
		const after = body
			.querySelector<HTMLElement>(`[data-stop="${to.stop}"]`)!
			.getBoundingClientRect().top;
		expect(after).toBeCloseTo(before, 1);
	});

	it('is null at the end the motion runs toward — vim stops, it does not wrap', () => {
		mount(12);
		const body = document.querySelector<HTMLElement>('.body')!;
		body.scrollTop = body.scrollHeight;
		expect(halfPage(1, 11)).toBeNull();
		body.scrollTop = 0;
		expect(halfPage(-1, 0)).toBeNull();
	});

	it('still moves one stop when half a page does not reach the next one', () => {
		mount(3, 300);
		expect(halfPage(1, 0)?.stop).toBe(1);
	});

	it('scrolls a stop taller than the pane, without moving the cursor off it', () => {
		mount(1, 400);
		const to = halfPage(1, 0);
		expect(to).toEqual({ stop: 0, scrollBy: VIEW_H / 2 });
	});

	it('…and stops once that block is scrolled through', () => {
		const body = mount(1, 400);
		body.scrollTop = body.scrollHeight;
		expect(halfPage(1, 0)).toBeNull();
	});

	it('is null when the cursor stop is not rendered', () => {
		mount(3);
		expect(halfPage(1, 9)).toBeNull();
	});
});
