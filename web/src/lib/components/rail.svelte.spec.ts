import { flushSync, mount, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import { putPrefs } from '$lib/api/client';
import { color } from '$lib/app/color.svelte';
import { BOX_DIAL, dialOptions, PREF_DEFAULTS, prefs } from '$lib/app/prefs.svelte';
import { app, railW, stripH } from '$lib/app/state.svelte';
import { RailFocus } from '$lib/app/surfaces/rail.svelte';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';
import { swapped } from '$lib/notes/word-index-testing';
import { bootTwins } from '$lib/twins';

import '$lib/styles/tokens.css';
import '$lib/styles/twins.css';

import Cmdline from '$lib/components/Cmdline.svelte';
import QueryPane from '$lib/components/QueryPane.svelte';
import Rail from '$lib/components/Rail.svelte';

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	putPrefs: vi.fn(async (patch: { pins?: string[] }) => ({
		hue: null,
		toured: false,
		pins: patch.pins ?? []
	}))
}));

const withPins = (...pins: string[]) => [
	'all',
	'search',
	'new note',
	'pin query',
	...pins,
	'report a problem',
	'help',
	'settings'
];

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

function open(nav: 'rail' | 'strip') {
	prefs.set('nav', nav);
	color.heard = true;
	notes.all = [];
	notes.loaded = true;
	app.panes = [];
	target = document.createElement('div');
	target.style.cssText = 'position: fixed; inset: 0; display: flex';
	document.body.append(target);
	mounted = mount(Rail, { target });
	flushSync();
	return target.querySelector<HTMLElement>('#nav')!;
}

const drawn = (mark: HTMLElement) => {
	const id = mark.querySelector('clipPath')!.id;
	return [...mark.querySelectorAll('svg *')].map((el) => [
		el.tagName,
		...[...el.attributes].map((a) => `${a.name}=${a.value.replace(id, 'clip')}`).sort()
	]);
};

const labels = (nav: HTMLElement) =>
	[...nav.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));

const key = (k: string) => {
	app.surface!.onKey(new KeyboardEvent('keydown', { key: k }));
	flushSync();
};

// With tokens.css loaded, the strip is wider than the default 414px viewport.
beforeAll(() => page.viewport(1280, 700));

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	document.getElementById('twins-boot')?.remove();
	app.overlay = null;
	app.surface = null;
	app.panes = [];
	color.pins = [];
	notes.me = null;
	vi.mocked(putPrefs).mockClear();
	prefs.set('nav', 'rail');
	prefs.set('vim', 'off');
	prefs.set('uiBox', PREF_DEFAULTS.uiBox);
});

describe('the nav', () => {
	it('opens as the rail, the width stackW leaves it', () => {
		expect(prefs.nav).toBe('rail');
		const nav = open('rail');
		expect(nav.offsetWidth).toBe(56);
		expect(app.stackW).toBe(app.viewport.w - railW());
		expect(app.stackH).toBe(app.viewport.h);
		expect(labels(nav)).toEqual(withPins());
	});

	it('is a strip as tall as stackH leaves it, under the strip setting', () => {
		const nav = open('strip');
		expect(nav.offsetHeight).toBe(40);
		expect(app.stackW).toBe(app.viewport.w);
		expect(app.stackH).toBe(app.viewport.h - stripH());
		expect(labels(nav)).toEqual(withPins());
	});

	it.each([
		['rail', '36px', 48, 36],
		['rail', '52px', 64, 52],
		['strip', '36px', 32, 28],
		['strip', '52px', 48, 44]
	] as const)(
		'in the %s, follows Control size: at %s it is %ipx, its buttons %ipx',
		(n, px, size, button) => {
			prefs.set('uiBox', dialOptions(BOX_DIAL, false).find(([name]) => name === px)![1]);
			const nav = open(n);
			const [box, room, left] =
				n === 'rail'
					? [nav.offsetWidth, app.viewport.w, app.stackW]
					: [nav.offsetHeight, app.viewport.h, app.stackH];
			expect(box).toBe(size);
			expect(left).toBeCloseTo(room - size, 2);
			expect(nav.querySelector<HTMLElement>('[aria-label="help"]')!.offsetHeight).toBe(button);
		}
	);

	it('in the rail, only shows a pin count in its tip, with faint shades when the pins fit', async () => {
		color.pins = ['tag:moss'];
		const nav = open('rail');
		const pin = nav.querySelector<HTMLElement>('[aria-label="tag:moss, 0 notes"]')!;
		expect(pin.textContent!.trim()).toBe('mos');
		const shelf = nav.querySelector<HTMLElement>('.shelf')!;
		for (const at of ['::before', '::after'])
			expect(getComputedStyle(shelf, at).opacity).toBe('0.3');
		await userEvent.hover(pin);
		expect(nav.querySelector('.tip')?.textContent).toBe('tag:moss · 0');
	});

	it.each(['rail', 'strip'] as const)('in the %s, opens what each button names', async (n) => {
		const nav = open(n);
		const click = (label: string) => userEvent.click(nav.querySelector(`[aria-label="${label}"]`)!);
		await click('search');
		expect(app.overlay).toBe('palette');
		await click('new note');
		expect(app.panes).toMatchObject([{ type: 'note', given: '' }]);
		expect(notes.all).toMatchObject([{ title: '', body: '' }]);
		await click('help');
		expect(app.overlay).toBe('help');
		await click('settings');
		expect(app.overlay).toBe('settings');
		app.overlay = null;
		app.closePaneOf(app.panes[0]!);
		flushSync();
		expect(notes.all).toEqual([]);
		await click('all');
		expect(app.panes).toMatchObject([{ type: 'query', q: '' }]);
	});

	it.each(['rail', 'strip'] as const)(
		'in the %s, the / bar leaves every button in sight and clickable',
		async (n) => {
			const nav = open(n);
			const bar = mount(Cmdline, { target: document.body });
			try {
				app.overlay = 'cmdline';
				flushSync();
				const line = document.querySelector<HTMLElement>('#cmdline')!;
				expect(line.getBoundingClientRect().left).toBe(n === 'rail' ? railW() : 0);
				expect(line.getBoundingClientRect().right).toBe(innerWidth);
				for (const b of nav.querySelectorAll('button')) {
					const r = b.getBoundingClientRect();
					const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
					expect(b.contains(hit), b.getAttribute('aria-label')!).toBe(true);
				}
				await userEvent.click(nav.querySelector('[aria-label="settings"]')!);
				expect(app.overlay).toBe('settings');
			} finally {
				void unmount(bar);
			}
		}
	);

	it('relabels the tip under the pointer when a click pins or unpins', async () => {
		const nav = open('rail');
		app.openQuery('tag:moss');
		flushSync();
		const pin = nav.querySelector<HTMLElement>('[aria-pressed]')!;
		const tip = () => nav.querySelector('.tip')?.textContent;
		await userEvent.hover(pin);
		expect(tip()).toBe('pin tag:moss');
		await userEvent.click(pin);
		await vi.waitFor(() => expect(tip()).toBe('unpin tag:moss'));
		await userEvent.click(pin);
		await vi.waitFor(() => expect(tip()).toBe('pin tag:moss'));
	});

	it("relabels a pin's tip under the pointer when its count changes", async () => {
		color.pins = ['tag:moss'];
		const nav = open('rail');
		const tip = () => nav.querySelector('.tip')?.textContent;
		await userEvent.hover(nav.querySelector('[aria-label="tag:moss, 0 notes"]')!);
		expect(tip()).toBe('tag:moss · 0');
		notes.all = [
			{
				id: 'm',
				title: 'm',
				body: '',
				tags: ['moss'],
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: '2026-01-01T00:00:00.000Z'
			}
		];
		await vi.waitFor(() => expect(tip()).toBe('tag:moss · 1'));
	});

	it("doesn't show a tip while the / bar is open, which would draw it half under the bar", () => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		const nav = open('rail');
		const bar = mount(Cmdline, { target: document.body });
		try {
			const settings = nav.querySelector('[aria-label="settings"]')!;
			const hover = () => {
				settings.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
				flushSync();
			};
			hover();
			expect(nav.querySelector('.tip')?.textContent).toBe('settings · Ctrl+,');
			app.overlay = 'cmdline';
			flushSync();
			expect(nav.querySelector('.tip')).toBeNull();
			hover();
			expect(nav.querySelector('.tip')).toBeNull();
			app.overlay = null;
			flushSync();
			expect(nav.querySelector('.tip')?.textContent).toBe('settings · Ctrl+,');
		} finally {
			void unmount(bar);
		}
	});

	it.each(['rail', 'strip'] as const)('in the %s, carries one of each tour anchor', (n) => {
		const nav = open(n);
		expect(nav.querySelectorAll('[data-tour="search"]')).toHaveLength(1);
		expect(nav.querySelectorAll('[data-tour="help"]')).toHaveLength(1);
		expect(nav.querySelectorAll('[data-tour="settings"]')).toHaveLength(1);
	});

	it.each(['rail', 'strip'] as const)(
		'in the %s, opens with the twins, outside the j/k order',
		(n) => {
			const nav = open(n);
			expect(nav.firstElementChild!.getAttribute('aria-label')).toBe('Ash Twin');
			expect(labels(nav)).toEqual(withPins());
		}
	);

	it('labels the twins on the rail Ash Twin, with no clock', async () => {
		const nav = open('rail');
		await userEvent.hover(nav.querySelector('[aria-label="Ash Twin"]')!);
		expect(nav.querySelector('.tip')?.textContent).toBe('Ash Twin');
	});

	it.each([
		['rail', '44px'],
		['rail', '52px'],
		['strip', '36px'],
		['strip', '52px']
	] as const)('in the %s at %s, draws the boot copy of the twins on the live mark', (n, px) => {
		const scale = dialOptions(BOX_DIAL, false).find(([name]) => name === px)![1];
		prefs.set('uiBox', scale);
		prefs.set('nav', n);
		document.documentElement.style.removeProperty('--box-scale');
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(1_320_000_000_000 + 754_321);
			bootTwins(new URL('/n/abc', location.href));
			expect(document.documentElement.style.getPropertyValue('--box-scale')).toBe(scale);
			const boot = document.getElementById('twins-boot')!;
			const live = open(n).querySelector<HTMLElement>('.twins')!;
			expect(live.getBoundingClientRect().toJSON()).toEqual(boot.getBoundingClientRect().toJSON());
			expect(drawn(live)).toEqual(drawn(boot));
			const turn = (el: HTMLElement) =>
				Number(el.querySelector('svg')!.getAnimations()[0]!.currentTime);
			expect(Math.abs(turn(live) - turn(boot))).toBeLessThan(100);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(['/login', '/m', '/m/n/abc', '/welcome'])(
		"doesn't draw a boot copy of the twins at %s",
		(path) => {
			bootTwins(new URL(path, location.href));
			expect(document.getElementById('twins-boot')).toBeNull();
		}
	);

	it.each(['help', 'settings'])(
		'under vim, a click on %s gives the keyboard back',
		async (name) => {
			prefs.set('vim', 'on');
			const nav = open('rail');
			app.focusRail();
			await userEvent.click(nav.querySelector(`[aria-label="${name}"]`)!);
			expect(app.overlay).toBe(name);
			expect(app.surface).toBeNull();
		}
	);

	it('under vim, ` walks the buttons with j/k and Enter runs the one selected', () => {
		prefs.set('vim', 'on');
		const nav = open('strip');
		app.focusRail();
		expect(app.surface).toBeInstanceOf(RailFocus);
		flushSync();
		const sel = () => nav.querySelector('.sel')!.getAttribute('aria-label');
		expect(sel()).toBe('all');
		key('j');
		expect(sel()).toBe('search');
		for (let i = 0; i < 9; i++) key('j');
		expect(sel()).toBe('settings');
		key('k');
		key('Enter');
		expect(app.overlay).toBe('help');
		expect(app.surface).toBeNull();
	});

	it.each([
		[',', ',', {}],
		['⌘,', ',', { metaKey: true }],
		['Ctrl+,', ',', { ctrlKey: true }],
		['?', '?', {}]
	] as const)('under vim, %s on the nav opens its button, as it does anywhere', (name, k, mod) => {
		const value = name.startsWith('⌘') ? 'MacIntel' : 'Win32';
		Object.defineProperty(navigator, 'platform', { value, configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		prefs.set('vim', 'on');
		color.pins = ['tag:moss', 'kelp'];
		open('rail');
		app.focusRail();
		app.surface!.onKey(new KeyboardEvent('keydown', { key: k, ...mod }));
		flushSync();
		expect(app.overlay).toBe(k === ',' ? 'settings' : 'help');
		expect(app.surface).toBeNull();
	});

	it.each(['rail', 'strip'] as const)(
		'in the %s, pins the focused query and lists it under the pin button',
		async (n) => {
			const nav = open(n);
			const pin = () => nav.querySelector<HTMLButtonElement>('[aria-pressed]')!;
			expect(pin().disabled).toBe(true);
			app.openQuery('tag:moss');
			flushSync();
			expect(pin().disabled).toBe(false);
			await userEvent.click(pin());
			expect(putPrefs).toHaveBeenLastCalledWith({ pins: ['tag:moss'] });
			expect(labels(nav)).toEqual(
				withPins('tag:moss, 0 notes').map((l) => (l === 'pin query' ? 'unpin query' : l))
			);
			expect(pin().getAttribute('aria-pressed')).toBe('true');
			await userEvent.click(pin());
			expect(putPrefs).toHaveBeenLastCalledWith({ pins: [] });
			expect(labels(nav)).toEqual(withPins());
		}
	);

	it.each(['rail', 'strip'] as const)(
		'in the %s, counts the notes each pin finds, and follows edits and the viewer',
		async (n) => {
			const at = (id: string, over: Partial<Note>): Note => ({
				id,
				title: id,
				body: '',
				tags: [],
				created_at: '2026-01-01T00:00:00.000Z',
				updated_at: `2026-01-0${id.charCodeAt(0) - 96}T00:00:00.000Z`,
				...over
			});
			color.pins = ['tag:inbox', 'tag:-', 'kelp', 'tag:ref kelp', 'tag:inbox tag:ref', '-tag:x'];
			const nav = open(n);
			notes.all = [
				at('a', { tags: ['inbox'], body: 'kelp forest' }),
				at('b', { tags: ['inbox', 'ref'], body: 'KELP\nnotes' }),
				at('c', { body: 'moss' }),
				at('d', { owner: 'u2' }),
				at('e', { title: 'Kelp title', tags: ['ref'], owner: 'u1' })
			];
			await swapped(notes);
			flushSync();
			const counts = () => labels(nav).filter((l) => l === 'all' || l!.endsWith(' notes'));
			expect(counts()[2]).toBe('tag:-, 2 notes');
			notes.me = 'u1';
			flushSync();
			expect(counts()).toEqual([
				'all',
				'tag:inbox, 2 notes',
				'tag:-, 1 notes',
				'kelp, 3 notes',
				'tag:ref kelp, 2 notes',
				'tag:inbox tag:ref, 1 notes',
				'-tag:x, 0 notes'
			]);
			notes.patchLocal('c', 'kelp too', 'copy');
			notes.patchMeta('c', { tags: ['inbox'] }, 'copy');
			flushSync();
			expect(counts()).toEqual([
				'all',
				'tag:inbox, 3 notes',
				'tag:-, 0 notes',
				'kelp, 4 notes',
				'tag:ref kelp, 2 notes',
				'tag:inbox tag:ref, 1 notes',
				'-tag:x, 0 notes'
			]);
		}
	);

	it('opens a pinned query, and shortens a long one on the strip', async () => {
		color.pins = ['tag:moss', 'a query far longer than the strip can hold'];
		const nav = open('strip');
		const chips = [...nav.querySelectorAll('.pins button')].map((b) => b.textContent!.trim());
		expect(chips[1]).toMatch(/^a query far longe… \d+$/);
		await userEvent.click(nav.querySelector('[aria-label="tag:moss, 0 notes"]')!);
		expect(app.panes).toMatchObject([{ type: 'query', q: 'tag:moss' }]);
	});

	it('in the rail, scrolls the pins between pin and help, with a shade at each end', async () => {
		prefs.set('vim', 'on');
		color.pins = Array.from({ length: 24 }, (_, i) => `tag:p${i}`);
		const nav = open('rail');
		const shelf = nav.querySelector<HTMLElement>('.shelf')!;
		const shades = () =>
			['::before', '::after'].map((at) => Number(getComputedStyle(shelf, at).opacity));
		const help = nav.querySelector('[aria-label="help"]')!.getBoundingClientRect();
		expect(shelf.scrollHeight).toBeGreaterThan(shelf.clientHeight);
		expect(shelf.getBoundingClientRect().bottom).toBeLessThan(help.top);
		await vi.waitFor(() => expect(shades()).toEqual([0.3, 1]));
		app.focusRail();
		for (let i = 0; i < 3 + 24; i++) key('j');
		await vi.waitFor(() => {
			const last = nav.querySelector('.sel')!;
			expect(last.getAttribute('aria-label')).toBe('tag:p23, 0 notes');
			expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
				shelf.getBoundingClientRect().bottom
			);
			const [top, bottom] = shades();
			expect(top).toBe(1);
			expect(bottom).toBeCloseTo(0.3, 2);
		});
		const tip = () => nav.querySelector('.tip')?.textContent;
		const frames = () =>
			new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
		await frames();
		expect(tip()).toBe('tag:p23 · 0');
		const top = shelf.scrollTop;
		key('j');
		key('j');
		await vi.waitFor(() => expect(tip()).toBe('help · ?'));
		await frames();
		expect(tip()).toBe('help · ?');
		expect(shelf.scrollTop).toBe(top);
		for (let i = 0; i < 25; i++) key('k');
		expect(nav.querySelector('.sel')!.getAttribute('aria-label')).toBe('tag:p0, 0 notes');
		await vi.waitFor(() => expect(shades()[0]).toBeCloseTo(0.3, 2));
	});

	it("in the rail, doesn't draw shades when there are no pins", () => {
		const nav = open('rail');
		const shelf = nav.querySelector<HTMLElement>('.shelf')!;
		for (const at of ['::before', '::after'])
			expect(getComputedStyle(shelf, at).display).toBe('none');
	});

	it('under vim, keeps the cursor on its button while the pins change under it', () => {
		prefs.set('vim', 'on');
		color.pins = ['tag:a', 'tag:b', 'tag:c'];
		const nav = open('rail');
		const sel = () => nav.querySelector('.sel')!.getAttribute('aria-label');
		app.focusRail();
		for (let i = 0; i < 8; i++) key('j');
		expect(sel()).toBe('help');
		color.pins = ['tag:a'];
		flushSync();
		expect(sel()).toBe('help');
		key('k');
		key('k');
		expect(sel()).toBe('tag:a, 0 notes');
		color.pins = [];
		flushSync();
		expect(sel()).toBe('report a problem');
		key('j');
		key('Enter');
		expect(app.overlay).toBe('help');
	});

	it("toggles the pin from the query pane's header, never for the everything-query", async () => {
		open('rail');
		app.openQuery('tag:moss');
		const host = document.createElement('div');
		target!.append(host);
		const pane = mount(QueryPane, { target: host, props: { pane: app.panes[0] as never } });
		flushSync();
		const pin = host.querySelector<HTMLButtonElement>('.pin')!;
		await userEvent.click(pin);
		expect(color.pins).toEqual(['tag:moss']);
		expect(pin.getAttribute('aria-label')).toBe('unpin query');
		await userEvent.click(pin);
		expect(color.pins).toEqual([]);
		void unmount(pane);

		app.panes = [];
		app.openQuery('');
		const blank = mount(QueryPane, { target: host, props: { pane: app.panes[0] as never } });
		flushSync();
		expect(host.querySelector<HTMLButtonElement>('.pin')!.disabled).toBe(true);
		void unmount(blank);
	});

	it("disables pin at the server's limit, but still lets a pin go", () => {
		color.pins = Array.from({ length: 24 }, (_, i) => `q${i}`);
		const nav = open('strip');
		const pin = () => nav.querySelector<HTMLButtonElement>('[aria-pressed]')!;
		app.openQuery('tag:new');
		flushSync();
		expect(pin().disabled).toBe(true);
		expect(pin().title).toBe('pin · at most 24 pins');
		app.panes = [];
		app.openQuery('q3');
		flushSync();
		expect(pin().disabled).toBe(false);
	});

	it.each(['rail', 'strip'] as const)(
		'in the %s, focuses the all pane already open instead of opening another',
		async (n) => {
			const nav = open(n);
			const all = () => nav.querySelector<HTMLButtonElement>('[aria-label="all"]')!;
			await userEvent.click(all());
			app.openQuery('tag:moss');
			flushSync();
			expect(app.focus).toBe(1);
			expect(all().getAttribute('aria-current')).toBeNull();
			await userEvent.click(all());
			expect(app.panes).toHaveLength(2);
			expect(app.focus).toBe(0);
			expect(all().getAttribute('aria-current')).toBe('true');
		}
	);

	it('under vim, Enter on all from the nav walk focuses the open pane', () => {
		prefs.set('vim', 'on');
		open('rail');
		app.openQuery('');
		app.openQuery('tag:moss');
		app.focusRail();
		key('Enter');
		expect(app.panes).toHaveLength(2);
		expect(app.focus).toBe(0);
	});

	it('matches a pin to its pane exactly as the pane stores its query', async () => {
		const nav = open('rail');
		app.openQuery('moss\u00a0');
		flushSync();
		await userEvent.click(nav.querySelector('[aria-pressed]')!);
		expect(color.pins).toEqual(['moss\u00a0']);
		app.openQuery('tag:x');
		flushSync();
		await userEvent.click(nav.querySelector('[aria-label="moss\u00a0, 0 notes"]')!);
		expect(app.panes).toHaveLength(2);
		expect(app.focus).toBe(0);
	});

	it('does not mark all on a query of a non-breaking space', () => {
		const nav = open('rail');
		app.openQuery('\u00a0');
		flushSync();
		expect(nav.querySelector('[aria-label="all"]')!.getAttribute('aria-current')).toBeNull();
	});
});
