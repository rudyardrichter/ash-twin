import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';
import { bootTwins, STILL } from '$lib/twins';

import '$lib/styles/tokens.css';
import '$lib/styles/twins.css';

import Twins from './Twins.svelte';

const motion = vi.hoisted(() => ({ reduce: false }));
vi.mock('svelte/motion', async (actual) => ({
	...(await actual<typeof import('svelte/motion')>()),
	prefersReducedMotion: {
		get current() {
			return motion.reduce;
		}
	}
}));

let mounted: Record<string, unknown> | null = null;
let target: HTMLElement | null = null;

function open() {
	target = document.createElement('div');
	target.style.cssText = '--twins-box: 44px; --twins-size: 44px';
	document.body.append(target);
	mounted = mount(Twins, { target });
	flushSync();
	return target.querySelector('svg')!;
}

const holdsStill = (svg: SVGSVGElement) => {
	expect(svg.getAnimations()).toEqual([]);
	expect(getComputedStyle(svg).rotate).toBe('45deg');
	expect(svg.querySelector('g')!.getAttribute('transform')).toBe(`translate(${-STILL.pivot} 0)`);
	expect(svg.querySelector('path')!.getAttribute('d')).toBe(STILL.column);
};

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	document.getElementById('twins-boot')?.remove();
	vi.useRealTimers();
	motion.reduce = false;
	prefs.set('twins', 'on');
	prefs.set('theme', PREF_DEFAULTS.theme);
});

describe('the twins mark', () => {
	it('turns on the wall clock', () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(1_320_000_000_000 + 12_345);
		const turns = open().getAnimations();
		expect(turns).toHaveLength(1);
		const turn = turns[0]!;
		expect(turn.playState).toBe('running');
		expect(Math.abs(Number(turn.currentTime) - 12_345)).toBeLessThan(100);
	});

	it('is labeled Ash Twin, with no clock', () => {
		open();
		const mark = target!.querySelector('.twins')!;
		expect(mark.getAttribute('aria-label')).toBe('Ash Twin');
		expect(mark.getAttribute('data-tip')).toBe('Ash Twin');
	});

	it('holds the favicon pose under reduced motion', () => {
		motion.reduce = true;
		holdsStill(open());
	});

	it('holds the favicon pose with Logo animation off, the boot copy too', () => {
		prefs.set('twins', 'off');
		bootTwins(new URL('/', location.href));
		holdsStill(document.querySelector<SVGSVGElement>('#twins-boot svg')!);
		holdsStill(open());
	});

	it('draws the boot copy in the forced theme, which the app then keeps', () => {
		prefs.set('theme', 'dark');
		document.documentElement.style.colorScheme = '';
		bootTwins(new URL('/', location.href));
		expect(document.documentElement.style.colorScheme).toBe('dark');
		expect(getComputedStyle(document.querySelector('#twins-boot .ash')!).fill).toBe(
			'rgb(147, 166, 137)'
		);
	});

	it('starts turning when Logo animation goes back on', () => {
		prefs.set('twins', 'off');
		const svg = open();
		prefs.set('twins', 'on');
		flushSync();
		expect(svg.getAnimations()).toHaveLength(1);
		expect(svg.querySelector('path')!.getAttribute('d')).not.toBe(STILL.column);
	});
});
