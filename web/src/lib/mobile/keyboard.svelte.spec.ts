import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { clearKeyboard, pinShell } from './keyboard';

const proto = VisualViewport.prototype;
const props = ['height', 'offsetTop', 'scale', 'width'] as const;
const original = props.map((p) => [p, Object.getOwnPropertyDescriptor(proto, p)!] as const);
const vp = { height: window.innerHeight, offsetTop: 0, scale: 1, width: window.innerWidth };
for (const p of props) Object.defineProperty(proto, p, { configurable: true, get: () => vp[p] });

/** Keyboard `keys` px tall, the layout viewport panned up by `pan` (what iOS
    does to reveal a focused input). */
function keyboard(keys: number, pan = 0, scale = 1) {
	Object.assign(vp, { height: window.innerHeight - keys, offsetTop: pan, scale });
	window.visualViewport!.dispatchEvent(new Event('resize'));
}

const shell = document.createElement('div');
const teardown: Array<() => void> = [];

function act(handle: { destroy(): void } | undefined) {
	if (handle) teardown.push(() => handle.destroy());
}

/** The shell with a column of `heights`, where 0 means `flex: 1`. */
function build<const H extends readonly number[]>(
	...heights: H
): { [K in keyof H]: HTMLDivElement } {
	shell.style.cssText = 'position: fixed; inset: 0; display: flex; flex-direction: column';
	document.body.append(shell);
	return heights.map((h) => {
		const el = document.createElement('div');
		el.style.cssText = h ? `flex: none; height: ${h}px` : 'flex: 1; min-height: 0';
		shell.append(el);
		return el;
	}) as { [K in keyof H]: HTMLDivElement };
}

function mount<const H extends readonly number[]>(
	...heights: H
): { [K in keyof H]: HTMLDivElement } {
	const kids = build(...heights);
	act(pinShell(shell));
	return kids;
}

const px = (v: string) => Math.round(parseFloat(v) || 0);

afterEach(() => {
	for (const off of teardown.splice(0)) off();
	shell.replaceChildren();
	shell.remove();
	keyboard(0);
});

afterAll(() => {
	for (const [p, desc] of original) Object.defineProperty(proto, p, desc);
});

describe('pinShell', () => {
	it('cancels the pan, so the shell stays where the reader left it', () => {
		mount(0);
		keyboard(300, 250);
		expect(Math.round(shell.getBoundingClientRect().top - vp.offsetTop)).toBe(0);
	});

	it('is the containing block for its fixed children at every pan', () => {
		const [, foot] = mount(0, 44);
		foot.style.cssText = 'position: fixed; left: 0; right: 0; bottom: 0; height: 44px';
		for (const pan of [0, 250]) {
			keyboard(300, pan);
			expect(Math.round(foot.getBoundingClientRect().bottom)).toBe(pan + window.innerHeight - 300);
		}
	});

	it('leaves the shell where it is when the offset is a scroll', () => {
		mount(0);
		keyboard(0, 101);
		expect(shell.style.transform).toBe('');
	});

	it('fits and pins itself to the visible height when the keys overlay', () => {
		mount(0);
		keyboard(400, 400);
		expect(shell.style.height).toBe(`${window.innerHeight - 400}px`);
		expect(px(shell.style.transform.replace('translate3d(0px,', ''))).toBe(400);
	});

	it('only drops the home indicator inset while the keys cover it', () => {
		mount(0);
		expect(shell.style.getPropertyValue('--safe-foot')).toBe('var(--safe-bottom)');
		keyboard(400, 400);
		expect(shell.style.getPropertyValue('--safe-foot')).toBe('0px');
		keyboard(0);
		expect(shell.style.getPropertyValue('--safe-foot')).toBe('var(--safe-bottom)');
	});

	it('gives the height back when the keys go', () => {
		mount(0);
		keyboard(400, 400);
		keyboard(0);
		expect(shell.style.height).toBe('');
		expect(shell.style.transform).toBe('');
	});

	it('reads a pinch-zoom as neither a pan nor a keyboard', () => {
		mount(0);
		keyboard(300, 250, 2);
		expect(shell.style.transform).toBe('');
		expect(shell.style.height).toBe('');
	});
});

describe('clearKeyboard', () => {
	it('lifts nothing inside a shell fitted to the visible height', () => {
		const [body, bar] = mount(0, 44);
		act(clearKeyboard(body, 'marginBottom'));
		act(clearKeyboard(bar, 'transform'));
		keyboard(300, 250);
		expect(body.style.marginBottom).toBe('');
		expect(bar.style.transform).toBe('');
	});

	it('reserves what the keys hide from a node with no shell fitted for it', () => {
		const node = document.createElement('div');
		node.style.cssText = 'position: fixed; left: 0; right: 0; bottom: 0; height: 44px';
		document.body.append(node);
		teardown.push(() => node.remove());
		act(clearKeyboard(node, 'marginBottom'));
		keyboard(300);
		expect(px(node.style.marginBottom)).toBe(300);
	});

	it('holds still across repeated viewport events', () => {
		const [body] = build(0);
		act(clearKeyboard(body, 'marginBottom'));
		keyboard(300);
		keyboard(300);
		keyboard(300);
		expect(px(body.style.marginBottom)).toBe(300);
	});

	it('reserves nothing under a pinch-zoom, which shrinks the same height', () => {
		const [body] = mount(0);
		act(clearKeyboard(body, 'marginBottom'));
		keyboard(400, 0, 2);
		expect(body.style.marginBottom).toBe('');
	});

	it('lifts nothing when the layout viewport took the keys, however stale the rect', () => {
		const [, bar] = build(0, 44);
		act(clearKeyboard(bar, 'transform'));
		// the frame after a layout-viewport resize, before the reflow
		shell.style.height = `${window.innerHeight + 300}px`;
		expect(bar.getBoundingClientRect().bottom).toBeGreaterThan(window.innerHeight);
		keyboard(0);
		expect(bar.style.transform).toBe('');
	});

	it('leaves a bottom-anchored node alone when the offset is a scroll', () => {
		const [, bar] = build(0, 44);
		act(clearKeyboard(bar, 'transform'));
		keyboard(0, 101);
		expect(bar.style.transform).toBe('');
	});

	it('gives both properties back when the keyboard goes away', () => {
		const [body, bar] = build(0, 44);
		act(clearKeyboard(body, 'marginBottom'));
		act(clearKeyboard(bar, 'transform'));
		keyboard(300, 250);
		keyboard(0);
		expect(body.style.marginBottom).toBe('');
		expect(bar.style.transform).toBe('');
	});
});
