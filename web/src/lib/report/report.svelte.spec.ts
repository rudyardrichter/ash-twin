import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { page, userEvent } from 'vitest/browser';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { sendReport, Unanswered } from '$lib/api/client';
import { prefs } from '$lib/app/prefs.svelte';
import { session } from '$lib/auth/session.svelte';
import { isMac } from '$lib/dom';
import Popup from '$lib/components/Popup.svelte';

import '../../routes/layout.css';
import '$lib/styles/tokens.css';

import Reporter from './Reporter.svelte';
import { REPORT_SEEN, reporting, type ShellFacts } from './reporting.svelte';

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	sendReport: vi.fn(async () => {})
}));

const FACTS: ShellFacts = {
	shell: 'phone',
	editing: false,
	keyboard: false,
	settings: false,
	search: false
};

let host: HTMLElement;
let mounted: Record<string, unknown> | null = null;
const pressed = vi.fn();
const typed = vi.fn();

const PAGE = `
	<button id="save" aria-label="tag:secret" style="position:fixed;left:20px;top:20px;width:80px;height:30px">save</button>
	<div data-note="n1" style="position:fixed;left:20px;top:120px;width:400px">
		<p data-line="4" style="font:16px/24px monospace">alpha <em>beta</em> gamma</p>
	</div>
	<div id="editor" contenteditable="true" data-line="7" style="position:fixed;left:20px;top:220px;width:400px;font:16px/24px monospace">secret words</div>
	<div data-private style="position:fixed;left:20px;top:300px"><p id="code">recovery code</p></div>
`;

/** Spec files that run in parallel share this localStorage, and some clear it. */
async function open(seen = true) {
	mounted ??= mount(Reporter, {
		target: document.body,
		props: { facts: () => FACTS }
	});
	if (seen) localStorage.setItem(REPORT_SEEN, '1');
	else localStorage.removeItem(REPORT_SEEN);
	reporting.start();
	flushSync();
	await vi.waitFor(() => expect(own('.card')).not.toBeNull());
}

const own = <T extends HTMLElement>(sel: string) =>
	document.querySelector<T>(`[data-report] ${sel}`);
const press = async (name: string) => {
	const all = [...document.querySelectorAll<HTMLElement>('[data-report] button')];
	await userEvent.click(all.find((b) => b.textContent?.trim() === name)!);
	flushSync();
};
const at = (x: number, y: number) => ({ position: { x, y } });
const details = () => vi.mocked(sendReport).mock.lastCall![1] as Record<string, unknown>;

async function sendWith(message: string) {
	await userEvent.fill(own('textarea')!, message);
	await press('Send');
}

// The first import can take longer than waitFor's default second.
beforeAll(() => import('./Report.svelte'));

beforeEach(async () => {
	await page.viewport(1000, 700);
	reporting.message = '';
	host = document.createElement('div');
	host.innerHTML = PAGE;
	document.body.append(host);
	host.querySelector('#save')!.addEventListener('click', pressed);
	window.addEventListener('keydown', typed);
});

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	flushSync();
	host.remove();
	window.removeEventListener('keydown', typed);
	localStorage.removeItem(REPORT_SEEN);
	session.required = false;
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

it('explains the report the first time only', async () => {
	await open(false);
	expect(own('.intro')).not.toBeNull();
	await press('Continue');
	expect(own('.intro')).toBeNull();
	expect(own('.chip')).not.toBeNull();
	expect(localStorage.getItem(REPORT_SEEN)).not.toBeNull();
});

it('outlines the part under the pointer, and a click there does not reach the app', async () => {
	await open();
	const save = host.querySelector('#save')!;
	await userEvent.hover(save);
	await vi.waitFor(() => {
		const [ring, box] = [own('.spot')!, save].map((el) => el.getBoundingClientRect());
		expect([ring!.x, ring!.y, ring!.width]).toEqual([box!.x, box!.y, box!.width]);
	});
	await userEvent.click(save);
	expect(pressed).not.toHaveBeenCalled();
	expect(own('dialog')).not.toBeNull();
	expect(document.activeElement).toBe(own('textarea'));
});

it('keeps the caret of an open editor until a part is chosen, and reports where it was', async () => {
	const editor = host.querySelector<HTMLElement>('#editor')!;
	editor.focus();
	document.getSelection()!.setBaseAndExtent(editor.firstChild!, 2, editor.firstChild!, 6);
	const blurred = vi.fn();
	editor.addEventListener('blur', blurred);
	await open(false);
	await press('Continue');
	await userEvent.hover(host.querySelector('p')!);
	await userEvent.keyboard('x');
	expect(blurred).not.toHaveBeenCalled();
	expect(editor.textContent).toBe('secret words');
	expect(typed).not.toHaveBeenCalled();

	await userEvent.click(host.querySelector('p')!);
	await sendWith('the caret jumps');
	expect(details().editor).toMatchObject({
		from: { noteLine: 7, column: 2, length: 12 },
		to: { noteLine: 7, column: 6, length: 12 }
	});
});

it('points at a place in a line, and only sends the words when asked', async () => {
	await open();
	const line = host.querySelector('p')!;
	const em = line.querySelector('em')!.getBoundingClientRect();
	const box = line.getBoundingClientRect();
	await userEvent.click(line, at(em.x - box.x + 2, 12));
	expect(own('q')!.textContent).toBe('alpha beta gamma');
	await sendWith('wrong font');
	const { spot } = details() as { spot: { path: string; text: object } };
	expect(spot.path).toMatch(/div\[data-note="n1"\].* > p\[data-line="4"\]$/);
	expect(spot.text).toMatchObject({ noteLine: 4, column: 6, length: 16 });
	expect(JSON.stringify(details())).not.toMatch(/alpha|beta|secret/);

	await open();
	await userEvent.click(line);
	await userEvent.click(own('input[type=checkbox]')!);
	await sendWith('wrong font');
	expect(details().words).toBe('alpha beta gamma');
});

it('does not offer the words of settings', async () => {
	await open();
	await userEvent.click(host.querySelector('#code')!);
	expect(own('dialog')).not.toBeNull();
	expect(own('input[type=checkbox]')).toBeNull();
	expect(own('pre')!.textContent).not.toContain('recovery code');
});

it('widens the choice with the up key and narrows it with the down key', async () => {
	await open();
	const line = host.querySelector('p')!;
	await userEvent.hover(line);
	const name = () => own('.name')!.textContent!.split(' ')[0];
	await vi.waitFor(() => expect(name()).toBe('line'));
	const wide = document.createElement('div');
	wide.style.padding = '20px';
	line.replaceWith(wide);
	wide.append(line);
	await userEvent.keyboard('{ArrowUp}');
	await vi.waitFor(() => expect(name()).toBe('area'));
	await userEvent.keyboard('{ArrowDown}');
	await vi.waitFor(() => expect(name()).toBe('line'));
});

it('shows what it sends', async () => {
	await open();
	await userEvent.click(host.querySelector('#save')!);
	const shown = JSON.parse(own('pre')!.textContent!);
	await sendWith('it is stuck');
	expect(vi.mocked(sendReport).mock.lastCall![0]).toBe('it is stuck');
	expect(JSON.parse(JSON.stringify(details()))).toEqual(shown);
	expect(shown.app.markdown).toBeTypeOf('string');
	expect(shown.settings.vim).toBe(prefs.vim);
	expect(reporting.open).toBe(false);
	expect(reporting.message).toBe('');
});

it('keeps the text when the report is not sent', async () => {
	vi.mocked(sendReport).mockRejectedValueOnce(new Unanswered('offline'));
	await open();
	await userEvent.click(host.querySelector('#save')!);
	await sendWith('it is stuck');
	await vi.waitFor(() => expect(own('.failure')!.textContent).not.toBe(''));
	expect(own<HTMLTextAreaElement>('textarea')!.value).toBe('it is stuck');
	expect(reporting.open).toBe(true);

	await press('Change');
	await userEvent.click(host.querySelector('p')!);
	expect(own('.failure')!.textContent).toBe('');
	expect(own<HTMLTextAreaElement>('textarea')!.value).toBe('it is stuck');
});

it('closes with Escape at each step', async () => {
	await open();
	await userEvent.keyboard('{Escape}');
	expect(reporting.open).toBe(false);
	await open();
	await userEvent.click(host.querySelector('#save')!);
	await userEvent.keyboard('{Escape}');
	expect(reporting.open).toBe(false);
	expect(typed).not.toHaveBeenCalled();
});

it('leaves a second report open when the first one is sent late', async () => {
	let sent = () => {};
	vi.mocked(sendReport).mockReturnValueOnce(new Promise((done) => (sent = done)));
	await open();
	await userEvent.click(host.querySelector('#save')!);
	await sendWith('the first');
	await press('Cancel');
	await open();
	await userEvent.click(host.querySelector('#save')!);
	await userEvent.fill(own('textarea')!, 'the second');
	sent();
	await new Promise((done) => setTimeout(done));
	expect(reporting.open).toBe(true);
	expect(reporting.message).toBe('the second');
});

it('closes when the app must sign in, and keeps the text', async () => {
	await open();
	await userEvent.click(host.querySelector('#save')!);
	await userEvent.fill(own('textarea')!, 'it is stuck');
	session.required = true;
	flushSync();
	expect(reporting.open).toBe(false);
	expect(reporting.message).toBe('it is stuck');
});

it('points at a part of an open popup, and does not close or read it', async () => {
	const onclose = vi.fn();
	const popup = mount(Popup, {
		target: host,
		props: {
			title: 'Your recovery code',
			width: '300px',
			buttons: [{ label: 'Done' }],
			opener: host.querySelector<HTMLElement>('#save')!,
			onclose,
			children: createRawSnippet(() => ({ render: () => '<p id="secret">horse battery</p>' }))
		}
	});
	flushSync();
	await open(false);
	await press('Continue');
	await userEvent.click(document.querySelector('#secret')!);
	expect(own('dialog')).not.toBeNull();
	expect(own('input[type=checkbox]')).toBeNull();
	await userEvent.keyboard('{Escape}');
	expect(reporting.open).toBe(false);
	expect(onclose).not.toHaveBeenCalled();
	await unmount(popup);
});

it('keeps the open editor and the open menu while the user reads the card', async () => {
	const editor = host.querySelector<HTMLElement>('#editor')!;
	editor.focus();
	const blurred = vi.fn();
	const away = vi.fn();
	editor.addEventListener('blur', blurred);
	document.addEventListener('pointerdown', away, true);
	await open(false);
	await userEvent.click(own('.intro p')!);
	await userEvent.click(own('.scrim')!, at(4, 4));
	await press('Continue');
	document.removeEventListener('pointerdown', away, true);
	expect(blurred).not.toHaveBeenCalled();
	expect(away).not.toHaveBeenCalled();
	expect(own('.chip')).not.toBeNull();
});

it('takes its keys before a menu that was open first', async () => {
	mounted = mount(Reporter, { target: document.body, props: { facts: () => FACTS } });
	flushSync();
	const menu = vi.fn();
	window.addEventListener('keydown', menu, true);
	await open();
	await userEvent.keyboard('{ArrowUp}{Escape}');
	window.removeEventListener('keydown', menu, true);
	expect(menu).not.toHaveBeenCalled();
	expect(reporting.open).toBe(false);
});

it.each(['paste', 'cut', 'beforeinput'])('does not let a %s edit the note', async (type) => {
	const editor = host.querySelector<HTMLElement>('#editor')!;
	editor.focus();
	const edited = vi.fn();
	editor.addEventListener(type, edited);
	await open();
	const e = new InputEvent(type, { bubbles: true, cancelable: true });
	editor.dispatchEvent(e);
	expect(e.defaultPrevented).toBe(true);
	expect(edited).not.toHaveBeenCalled();
});

it.each(['MacIntel', 'Linux x86_64'])('opens and closes with the chord on %s', (platform) => {
	vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
	// The period needs Shift on some keyboards.
	mounted = mount(Reporter, { target: document.body, props: { facts: () => FACTS } });
	flushSync();
	for (const shiftKey of [false, true])
		for (const opened of [true, false]) {
			const mod = isMac() ? { metaKey: true } : { ctrlKey: true };
			window.dispatchEvent(
				new KeyboardEvent('keydown', { key: '.', shiftKey, cancelable: true, ...mod })
			);
			expect(reporting.open).toBe(opened);
		}
});

it('keeps the outline when the form ends the editor that drew the part', async () => {
	await open();
	const line = host.querySelector('p')!;
	await userEvent.click(line);
	const { top, width } = line.getBoundingClientRect();
	line.remove();
	await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
	const ring = own('.spot')!.getBoundingClientRect();
	expect([ring.top, ring.width]).toEqual([top, width]);
});

it('does not offer hidden text', async () => {
	const probe = document.createElement('span');
	probe.style.visibility = 'hidden';
	probe.textContent = 'xxxx1';
	host.querySelector('p')!.append(probe);
	await open();
	await userEvent.click(host.querySelector('p')!);
	expect(own('q')!.textContent).toBe('alpha beta gamma');
});
