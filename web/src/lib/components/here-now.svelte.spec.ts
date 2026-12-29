import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import HereNow, { hereLine, SETTLE_MS } from './HereNow.svelte';

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	vi.useRealTimers();
});

describe('hereLine', () => {
	it('names one, two, or more people', () => {
		expect(hereLine([])).toBe('');
		expect(hereLine(['mira'])).toBe('mira is here');
		expect(hereLine(['mira', 'cara'])).toBe('mira and cara are here');
		expect(hereLine(['mira', 'cara', 'jun'])).toBe('mira, cara and jun are here');
	});
});

describe('HereNow', () => {
	it('says who is here once the comings and goings settle, and nothing on screen', () => {
		vi.useFakeTimers();
		const props = $state({ here: [] as string[] });
		target = document.createElement('div');
		document.body.append(target);
		app = mount(HereNow, { target, props });
		flushSync();
		const region = target.querySelector<HTMLElement>('[role="status"]')!;
		const said = () => region.textContent;
		vi.advanceTimersByTime(SETTLE_MS);
		flushSync();
		expect(said()).toBe('');

		props.here = ['mira', 'cara'];
		flushSync();
		vi.advanceTimersByTime(SETTLE_MS / 2);
		props.here = ['mira'];
		flushSync();
		vi.advanceTimersByTime(SETTLE_MS - 1);
		flushSync();
		expect(said()).toBe('');
		vi.advanceTimersByTime(1);
		flushSync();
		expect(said()).toBe('mira is here');

		props.here = [];
		flushSync();
		vi.advanceTimersByTime(SETTLE_MS);
		flushSync();
		expect(said()).toBe('no one else is here');

		const box = region.getBoundingClientRect();
		expect(box.width * box.height).toBeLessThanOrEqual(1);
	});
});
