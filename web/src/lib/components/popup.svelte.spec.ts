import { type ComponentProps, createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { prefs } from '$lib/app/prefs.svelte';
import Popup from '$lib/components/Popup.svelte';
import '$lib/styles/tokens.css';
// the app's reset, which zeroes the margin that centers a dialog
import '../../routes/layout.css';

let opener: HTMLButtonElement | null = null;
let mounted: ReturnType<typeof mount<ComponentProps<typeof Popup>, { shut: () => void }>> | null =
	null;
const press = vi.fn<() => void>();
const onclose = vi.fn<() => void>();

type Buttons = ComponentProps<typeof Popup>['buttons'];

function open(
	body = '<span>Every other session ends.</span>',
	width = '340px',
	buttons: Buttons = [{ label: 'Cancel' }, { label: 'Sign out', go: true, press }]
) {
	opener = document.createElement('button');
	document.body.append(opener);
	opener.focus();
	mounted = mount(Popup, {
		target: document.body,
		props: {
			title: 'Sign out everywhere else?',
			width,
			opener,
			onclose,
			buttons,
			children: createRawSnippet(() => ({ render: () => body }))
		}
	});
	flushSync();
}

const dialog = () => document.querySelector('dialog')!;
const button = (label: string) =>
	[...dialog().querySelectorAll('button')].find((b) => b.textContent === label)!;

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	opener?.remove();
	opener = null;
	vi.resetAllMocks();
	prefs.set('vim', 'off');
});

describe('the popup', () => {
	it('opens as a modal dialog with focus on its first button', () => {
		open();
		expect(dialog().matches(':modal')).toBe(true);
		expect(dialog().getAttribute('aria-label')).toBe('Sign out everywhere else?');
		expect(document.activeElement).toBe(button('Cancel'));
	});

	it('is in the middle of the screen', () => {
		open();
		const box = dialog().getBoundingClientRect();
		expect(box.left + box.width / 2).toBeCloseTo(innerWidth / 2, 0);
		expect(box.top + box.height / 2).toBeCloseTo(innerHeight / 2, 0);
	});

	it('is as wide as its caller allows, and never wider than the screen', () => {
		open();
		expect(dialog().getBoundingClientRect().width).toBe(Math.min(340, innerWidth - 28));
		void unmount(mounted!);
		open(undefined, '2000px');
		expect(dialog().getBoundingClientRect().width).toBe(innerWidth - 28);
	});

	it('scrolls a body taller than the screen, and keeps its buttons in view', () => {
		open('<div style="height: 3000px">tall</div>');
		const body = dialog().querySelector('.text')!;
		expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
		const box = dialog().getBoundingClientRect();
		expect(box.top).toBeGreaterThanOrEqual(0);
		expect(box.bottom).toBeLessThanOrEqual(innerHeight);
		expect(button('Sign out').getBoundingClientRect().bottom).toBeLessThan(box.bottom);
	});

	it('closes from a button with nothing to press, and gives the focus back', async () => {
		open();
		await userEvent.click(button('Cancel'));
		expect(onclose).toHaveBeenCalledOnce();
		expect(press).not.toHaveBeenCalled();
		expect(dialog().open).toBe(false);
		expect(document.activeElement).toBe(opener);
	});

	it('presses a button once, after it has closed', async () => {
		open();
		press.mockImplementation(() => {
			expect(dialog().open).toBe(false);
			expect(onclose).toHaveBeenCalledOnce();
		});
		await userEvent.click(button('Sign out'));
		expect(press).toHaveBeenCalledOnce();
		expect(onclose).toHaveBeenCalledOnce();
	});

	it.each(['{Escape}', '{Control>}c{/Control}'])(
		'closes on %s and presses nothing',
		async (esc) => {
			prefs.set('vim', 'on');
			open();
			await userEvent.keyboard(esc);
			expect(onclose).toHaveBeenCalledOnce();
			expect(press).not.toHaveBeenCalled();
			expect(document.activeElement).toBe(opener);
		}
	);

	it('stays open on Ctrl-C off a Mac with Vim keys off, where the chord copies', async () => {
		Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
		onTestFinished(() => void Reflect.deleteProperty(navigator, 'platform'));
		prefs.set('vim', 'off');
		open();
		await userEvent.keyboard('{Control>}c{/Control}');
		expect(onclose).not.toHaveBeenCalled();
		expect(dialog().open).toBe(true);
	});

	it('closes on a click on its backdrop, and not on one in its box', async () => {
		open();
		await userEvent.click(dialog().querySelector('h3')!);
		expect(onclose).not.toHaveBeenCalled();
		dialog().dispatchEvent(new MouseEvent('click', { bubbles: true }));
		expect(onclose).toHaveBeenCalledOnce();
		expect(press).not.toHaveBeenCalled();
	});

	it('answers once when the browser closes it', () => {
		open();
		dialog().close();
		dialog().dispatchEvent(new Event('close'));
		dialog().dispatchEvent(new Event('close'));
		expect(onclose).toHaveBeenCalledOnce();
	});

	it('lets no key out to the window', async () => {
		open();
		const seen = vi.fn();
		addEventListener('keydown', seen);
		await userEvent.keyboard('j');
		await userEvent.keyboard('{Tab}');
		await userEvent.keyboard('{Escape}');
		removeEventListener('keydown', seen);
		expect(seen).not.toHaveBeenCalled();
	});

	// A click on text that doesn't take focus leaves the focus on the page.
	it('keeps its keys after a click on its text', async () => {
		open();
		await userEvent.click(dialog().querySelector('.text')!);
		const seen = vi.fn();
		addEventListener('keydown', seen);
		await userEvent.keyboard('j');
		await userEvent.keyboard('{Escape}');
		removeEventListener('keydown', seen);
		expect(seen).not.toHaveBeenCalled();
		expect(onclose).toHaveBeenCalledOnce();
	});

	it('lets what is in it hear a key before the popup stops it', async () => {
		open();
		const inside = vi.fn();
		const seen = vi.fn();
		dialog().querySelector('.box')!.addEventListener('keydown', inside);
		addEventListener('keydown', seen);
		await userEvent.keyboard('x');
		removeEventListener('keydown', seen);
		expect(inside).toHaveBeenCalledOnce();
		expect(seen).not.toHaveBeenCalled();
	});

	it('stays open at the press of a button that says so, and presses it each time', async () => {
		open(undefined, undefined, [{ label: 'Cancel' }, { label: 'Share key', stays: true, press }]);
		await userEvent.click(button('Share key'));
		await userEvent.click(button('Share key'));
		expect(press).toHaveBeenCalledTimes(2);
		expect(onclose).not.toHaveBeenCalled();
		expect(dialog().open).toBe(true);
		await userEvent.click(button('Cancel'));
		expect(onclose).toHaveBeenCalledOnce();
	});

	it("doesn't take a press of a button that is disabled", async () => {
		open(undefined, undefined, [
			{ label: 'Cancel' },
			{ label: 'Share key', disabled: true, press }
		]);
		expect(button('Share key').disabled).toBe(true);
		expect(button('Cancel').disabled).toBe(false);
		await userEvent.click(button('Share key'), { force: true });
		expect(press).not.toHaveBeenCalled();
		expect(dialog().open).toBe(true);
	});

	it('closes when its caller says so, as "Cancel" does', () => {
		open();
		mounted!.shut();
		mounted!.shut();
		expect(onclose).toHaveBeenCalledOnce();
		expect(press).not.toHaveBeenCalled();
		expect(dialog().open).toBe(false);
		expect(document.activeElement).toBe(opener);
	});

	it("doesn't take a press from a held Enter", () => {
		open();
		const held = new KeyboardEvent('keydown', {
			key: 'Enter',
			repeat: true,
			bubbles: true,
			cancelable: true
		});
		button('Cancel').dispatchEvent(held);
		expect(held.defaultPrevented).toBe(true);
		expect(onclose).not.toHaveBeenCalled();
	});
});
