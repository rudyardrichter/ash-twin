import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

import { pinShell } from '$lib/mobile/keyboard';

import BottomSheet from '$lib/components/BottomSheet.svelte';

import '$lib/styles/tokens.css';

// A headless browser never raises a software keyboard.
const proto = VisualViewport.prototype;
const props = ['height', 'offsetTop', 'scale', 'width'] as const;
const original = props.map((p) => [p, Object.getOwnPropertyDescriptor(proto, p)!] as const);
const vp = { height: window.innerHeight, offsetTop: 0, scale: 1, width: window.innerWidth };
for (const p of props) Object.defineProperty(proto, p, { configurable: true, get: () => vp[p] });

const KEYS = 300;
const PAN = 250;
// env(safe-area-inset-top) is zero here, so the shell sets the inset the notch
// cases need.
const SAFE_TOP = 47;
const SAFE_BOTTOM = 34;

function keyboard(keys: number, pan = 0) {
	Object.assign(vp, { height: window.innerHeight - keys, offsetTop: pan });
	window.visualViewport!.dispatchEvent(new Event('resize'));
}

const teardown: Array<() => void> = [];

/** A BottomSheet in the pinned mobile shell, with `body` px of content around
    a text input. */
async function open(body: number): Promise<{ sheet: HTMLElement; props: { open: boolean } }> {
	const shell = document.createElement('div');
	shell.style.cssText = 'position: fixed; inset: 0; display: flex; flex-direction: column';
	shell.style.setProperty('--safe-top', `${SAFE_TOP}px`);
	shell.style.setProperty('--safe-bottom', `${SAFE_BOTTOM}px`);
	document.body.append(shell);
	const props = $state({
		open: true,
		children: createRawSnippet(() => ({
			render: () => `<div style="height: ${body}px"><input type="text" /></div>`
		}))
	});
	const app = mount(BottomSheet, { target: shell, props });
	flushSync();
	const pin = pinShell(shell);
	teardown.push(() => {
		pin.destroy();
		void unmount(app);
		shell.remove();
	});
	const sheet = shell.querySelector<HTMLElement>('section.sheet')!;
	// the sheet parks itself off screen until its ResizeObserver has measured it
	await vi.waitUntil(() => sheet.style.visibility === 'visible');
	return { sheet, props };
}

/** The grabber is the one input that re-runs the sheet's placement effect
    without waiting for a resize to be observed. */
function tapHandle(sheet: HTMLElement) {
	const handle = sheet.querySelector<HTMLElement>('.handle')!;
	handle.setPointerCapture = () => {};
	for (const type of ['pointerdown', 'pointerup']) {
		handle.dispatchEvent(new PointerEvent(type, { bubbles: true, clientY: 500 }));
	}
	flushSync();
}

afterEach(() => {
	for (const off of teardown.splice(0)) off();
	keyboard(0);
});

afterAll(() => {
	for (const [p, desc] of original) Object.defineProperty(proto, p, desc);
});

it.each([0, PAN])('rests on the keys, not a keyboard above them (pan %i)', async (pan) => {
	const { sheet } = await open(120);
	keyboard(KEYS, pan);
	expect(Math.round(sheet.getBoundingClientRect().bottom)).toBe(pan + window.innerHeight - KEYS);
});

// The sheet's top stops at the safe-area inset, or the status bar would cover
// the grabber.
it('never stands taller than the strip the keys leave', async () => {
	const { sheet } = await open(3000);
	keyboard(KEYS, PAN);
	const rect = sheet.getBoundingClientRect();
	expect(Math.round(rect.top)).toBe(PAN + SAFE_TOP);
	expect(Math.round(rect.height)).toBe(window.innerHeight - KEYS - SAFE_TOP);
});

it('only casts a shadow while it is up', async () => {
	const { sheet, props } = await open(120);
	expect(getComputedStyle(sheet).boxShadow).not.toBe('none');
	props.open = false;
	flushSync();
	await vi.waitFor(() => expect(getComputedStyle(sheet).boxShadow).toBe('none'));
});

it('stays up when its content resizes under it', async () => {
	const { sheet } = await open(120);
	const content = sheet.querySelector<HTMLElement>('div[style]')!;
	// set synchronously, so the effect reads the new height before the observer runs
	content.style.height = '600px';
	tapHandle(sheet);
	expect(Math.round(sheet.getBoundingClientRect().bottom)).toBe(window.innerHeight);
});

it('parks fully off screen after the keys give the foot inset back', async () => {
	const { sheet, props } = await open(120);
	keyboard(KEYS, PAN);
	tapHandle(sheet);
	props.open = false;
	flushSync();
	await vi.waitFor(() =>
		expect(sheet.getBoundingClientRect().top).toBeGreaterThanOrEqual(
			PAN + window.innerHeight - KEYS - 1
		)
	);
	keyboard(0);
	await vi.waitFor(() =>
		expect(Math.round(sheet.getBoundingClientRect().top)).toBeGreaterThanOrEqual(window.innerHeight)
	);
});

it('takes its controls out of reach once it closes', async () => {
	const { sheet, props } = await open(120);
	const input = sheet.querySelector('input')!;
	expect(sheet.getAttribute('role')).toBe('dialog');
	props.open = false;
	flushSync();
	expect(sheet.inert).toBe(true);
	expect(sheet.hasAttribute('role')).toBe(false);
	expect(sheet.hasAttribute('aria-modal')).toBe(false);
	input.focus();
	expect(document.activeElement).not.toBe(input);
	await vi.waitFor(() =>
		expect(Math.round(sheet.getBoundingClientRect().top)).toBeGreaterThanOrEqual(window.innerHeight)
	);
	props.open = true;
	flushSync();
	expect(sheet.inert).toBe(false);
	expect(sheet.getAttribute('role')).toBe('dialog');
	input.focus();
	expect(document.activeElement).toBe(input);
});
