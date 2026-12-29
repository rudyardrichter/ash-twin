import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleKeydown } from '$lib/app/keys';
import { app } from '$lib/app/state.svelte';
import { account, passkeys, sessions } from '$lib/auth/account.svelte';
import type { PasskeyInfo, SessionInfo } from '$lib/auth/apert';
import { CREDENTIAL_KEY } from '$lib/auth/auth';
import type { AnswerShown, AskShown } from '$lib/keys/ask';
import KeyStrip from '$lib/keys/KeyStrip.svelte';
import { LINES } from '$lib/keys/lines';
import { keys, NO_LIST, type Ask, type KeyList } from '$lib/keys/state.svelte';

import Settings from '$lib/components/Settings.svelte';
import '$lib/styles/tokens.css';
import '../../routes/layout.css';

const MISMATCH = "That code doesn't match. Try again.";
const UNFINISHED = "Setup didn't finish. Try again.";
const NO_KEY =
	"Couldn't set up this device. The other device couldn't share your key. Try another way.";
const GONE = 'That device is no longer asking to be set up.';
const CANNOT =
	"This device can't share your key right now. Use another device, or set up that device with your recovery code.";

const fake = vi.hoisted(() => ({
	me: vi.fn(),
	link: vi.fn(),
	passkeys: { list: vi.fn(), add: vi.fn(), rename: vi.fn(), remove: vi.fn() },
	sessions: { list: vi.fn(), revoke: vi.fn(), revokeOthers: vi.fn() }
}));
const setup = vi.hoisted(() => ({
	setUpWithPasskey: vi.fn(),
	setUpFromCode: vi.fn(),
	removeDevices: vi.fn(),
	lastWayIn: vi.fn()
}));
const sync = vi.hoisted(() => ({ readKeys: vi.fn(), start: vi.fn(), chain: vi.fn() }));

/** The module of an ask, with what each end shows set by each test. */
const ask = vi.hoisted(() => {
	type Watch = (shown: unknown) => void;
	const asks = new Set<Watch>();
	const answers = new Set<Watch>();
	const state = {
		asked: { is: 'idle' } as unknown,
		answered: { is: 'typing', line: null } as unknown
	};
	const tell = (to: Set<Watch>, shown: unknown) => [...to].forEach((watch) => watch(shown));
	return {
		show(shown: unknown) {
			tell(asks, (state.asked = shown));
		},
		say(shown: unknown) {
			tell(answers, (state.answered = shown));
		},
		watchers: () => asks.size + answers.size,
		module: {
			ASK_LINES: { mismatch: "That code doesn't match. Try again." },
			watchAsk(watch: Watch) {
				asks.add(watch);
				watch(state.asked);
				return () => asks.delete(watch);
			},
			watchAnswer(watch: Watch) {
				answers.add(watch);
				watch(state.answered);
				return () => answers.delete(watch);
			},
			startAsk: vi.fn(),
			stopAsk: vi.fn(),
			resumeAsk: vi.fn(),
			readAsks: vi.fn(),
			answerAsk: vi.fn(),
			shareKey: vi.fn(),
			closeAnswer: vi.fn()
		}
	};
});

vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake
}));
vi.mock('$lib/auth/remembered', async (original) => ({
	...(await original<typeof import('$lib/auth/remembered')>()),
	remember: () => {},
	remembered: () => ({ id: 'u1', handle: 'dev' }),
	unsharedKey: () => Promise.resolve(false)
}));
vi.mock('$lib/keys/state.svelte', async (original) => ({
	...(await original<typeof import('$lib/keys/state.svelte')>()),
	ENCRYPTION: true
}));
vi.mock('$lib/keys/setup', () => setup);
vi.mock('$lib/keys/sync', () => sync);
vi.mock('$lib/keys/ask', () => ask.module);

const show = (shown: AskShown) => {
	ask.show(shown);
	flushSync();
};
const say = (shown: AnswerShown) => {
	ask.say(shown);
	flushSync();
};

const NOW = Date.now();
const es256 = { publicKey: 'c3BraQ', alg: -7 };
const mac: PasskeyInfo = {
	...es256,
	id: 'cred-mac',
	label: 'MacBook',
	created_at: NOW,
	last_used_at: NOW
};
const here: SessionInfo = {
	id: 's-here',
	label: 'Safari on macOS',
	created_at: NOW,
	last_seen_at: NOW,
	current: true
};
const firefox: SessionInfo = {
	id: 's-firefox',
	label: 'Firefox on Windows',
	created_at: NOW,
	last_seen_at: NOW,
	current: false
};

const LIST: KeyList = {
	read: 'answered',
	device: 'r-here',
	devices: [
		{
			recipient: 'r-here',
			label: 'Safari on macOS',
			seen: NOW / 1000,
			sessions: ['s-here'],
			unshared: false
		}
	],
	passkeys: [{ id: mac.id, approves: true, supported: true, deleted: false }],
	codeMade: NOW / 1000
};

const asked = (session: string, label: string, id = `ask-${session}`): Ask => ({
	id,
	session,
	made: NOW / 1000,
	failed: 0,
	x25519: 'eA',
	ecdsa: 'ZQ',
	label,
	sid: 'c2lk',
	message: 'bQ',
	passkey: null
});
const fromFirefox = asked('s-firefox', 'Firefox on Windows');

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;
let stripTarget: HTMLElement | null = null;
let strip: Record<string, unknown> | null = null;
const record = { ask: null as unknown };
const openSettings = vi.fn();

const text = (el: Element | null | undefined) =>
	(el?.textContent ?? '').replace(/\s+/g, ' ').trim();
const part = (name: string) =>
	[...target!.querySelectorAll('.part')].find((p) => text(p.querySelector('h3')) === name);
const button = (within: Element | Document, label: string) =>
	[...within.querySelectorAll('button')].find((b) => text(b) === label);
const labels = (within: Element) => [...within.querySelectorAll('button')].map(text);
const row = (name: string, has: string) =>
	[...part(name)!.querySelectorAll('.row')].find((r) => text(r).includes(has))!;
const notes = () => part('Private notes')!;
const dialog = () => document.querySelector('dialog');
const bar = () => document.querySelector('.strip');
const dark = (within: Element) => [...within.querySelectorAll('.btn.go')].map(text);

function setUp(list: Partial<KeyList> = {}) {
	Object.assign(keys, { on: true, setUp: true, needsSetup: false, list: { ...LIST, ...list } });
}

function notSetUp(list: Partial<KeyList> = {}) {
	const none = { ...LIST, device: null, devices: [], ...list };
	Object.assign(keys, { on: true, setUp: false, needsSetup: true, list: none });
}

async function open() {
	app.openSettings('account');
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Settings, { target });
	await vi.waitFor(() => expect(part('Passkeys')?.querySelector('.row')).toBeTruthy());
	await vi.waitFor(() => expect(part('Private notes')?.querySelector('.body')).toBeTruthy());
	flushSync();
}

function showStrip() {
	stripTarget = document.createElement('div');
	document.body.append(stripTarget);
	strip = mount(KeyStrip, { target: stripTarget, props: { open: openSettings } });
	flushSync();
}

async function click(el: Element | undefined | null) {
	expect(el).toBeTruthy();
	await userEvent.click(el!);
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

async function type(field: HTMLInputElement, typed: string) {
	await userEvent.fill(field, typed);
	await new Promise((r) => setTimeout(r, 0));
	flushSync();
}

beforeEach(() => {
	fake.me.mockResolvedValue({
		user: { id: 'u1', handle: 'dev', display_name: 'Hal Quill', created_at: 0, disabled_at: null }
	});
	fake.passkeys.list.mockResolvedValue([mac]);
	fake.sessions.list.mockResolvedValue([here, firefox]);
	fake.link.mockResolvedValue({
		url: 'https://ashtwin.net/invite#9d2eXv3nQm8Kc0TzLr5WbY1uJp7Hs4GdEa6FoNi271c0',
		expiresAt: Date.now() + 600_000
	});
	sync.readKeys.mockResolvedValue(undefined);
	record.ask = null;
	sync.chain.mockImplementation(() =>
		Promise.resolve({ db: { get: () => Promise.resolve(record.ask) } })
	);
	setup.lastWayIn.mockResolvedValue(false);
	for (const made of ['startAsk', 'stopAsk', 'readAsks', 'answerAsk'] as const) {
		ask.module[made].mockResolvedValue(undefined);
	}
	ask.module.resumeAsk.mockResolvedValue(true);
	ask.module.closeAnswer.mockImplementation(() => ask.say({ is: 'typing', line: null }));
	localStorage.setItem(CREDENTIAL_KEY, mac.id);
	addEventListener('keydown', handleKeydown);
});

afterEach(() => {
	removeEventListener('keydown', handleKeydown);
	if (mounted) void unmount(mounted);
	if (strip) void unmount(strip);
	mounted = strip = null;
	target?.remove();
	stripTarget?.remove();
	target = stripTarget = null;
	app.overlay = null;
	app.settingsPage = null;
	app.settingsSel = 0;
	passkeys.rows = sessions.rows = null;
	passkeys.failed = sessions.failed = null;
	account.leaving = 'idle';
	Object.assign(keys, {
		offered: true,
		on: false,
		setUp: false,
		needsSetup: false,
		problem: null,
		have: 0,
		showPart: null,
		list: NO_LIST,
		answering: null,
		asks: []
	});
	ask.show({ is: 'idle' });
	ask.say({ is: 'typing', line: null });
	localStorage.removeItem(CREDENTIAL_KEY);
	vi.useRealTimers();
	vi.resetAllMocks();
});

describe('"Another device", in the private notes part', () => {
	const digits = () => text(notes().querySelector('.code'));

	it('is the second of the three ways, and the first has the dark border', async () => {
		notSetUp();
		await open();
		expect(labels(notes())).toEqual([
			'Your passkey',
			'Another device',
			'Your recovery code',
			'How this works'
		]);
		expect(dark(notes())).toEqual(['Your passkey']);
		expect(notes().querySelector('.code')).toBeNull();
	});

	it('starts an ask, and shows the text, the digits as two groups of three, and that it waits', async () => {
		notSetUp();
		ask.module.startAsk.mockImplementation(() => {
			ask.show({ is: 'asking', digits: '482913', line: null });
			return Promise.resolve();
		});
		await open();
		await click(button(notes(), 'Another device'));
		expect(ask.module.startAsk).toHaveBeenCalledExactlyOnceWith();
		const shown = [...notes().querySelectorAll('.btns, .ask, .code, .wait')].map(text);
		expect(shown).toEqual([
			'Set up with Your passkey Another device Your recovery code',
			'Type this code on another device.',
			'482 913',
			'Waiting for your other device.',
			'How this works'
		]);
		expect(notes().querySelector('[role="alert"]')).toBeNull();
		expect(dark(notes())).toEqual(['Your passkey']);
	});

	it('shows the line of a wrong code under the digits, and new digits after three wrong tries', async () => {
		notSetUp();
		ask.show({ is: 'asking', digits: '482913', line: null });
		await open();
		show({ is: 'asking', digits: '482913', line: MISMATCH });
		const line = notes().querySelector('[role="alert"]')!;
		expect(text(line)).toBe(MISMATCH);
		expect(text(line.querySelector('b'))).toBe("That code doesn't match.");
		expect(notes().querySelector('.wait')!.nextElementSibling).toBe(line);
		expect(digits()).toBe('482 913');
		show({ is: 'asking', digits: '007105', line: MISMATCH });
		expect(digits()).toBe('007 105');
	});

	it("shows the digits again when the part opens during an ask, and doesn't start a second ask", async () => {
		notSetUp();
		ask.show({ is: 'asking', digits: '482913', line: null });
		await open();
		expect(digits()).toBe('482 913');
		await click(button(notes(), 'Another device'));
		expect(ask.module.startAsk).not.toHaveBeenCalled();
	});

	it('stops the ask when another way is pressed', async () => {
		notSetUp();
		setup.setUpWithPasskey.mockResolvedValue({ step: 'failed', line: LINES.passkey });
		ask.module.stopAsk.mockImplementation(() => {
			ask.show({ is: 'idle' });
			return Promise.resolve();
		});
		ask.show({ is: 'asking', digits: '482913', line: null });
		await open();
		await click(button(notes(), 'Your passkey'));
		expect(ask.module.stopAsk).toHaveBeenCalledOnce();
		expect(notes().querySelector('.code')).toBeNull();

		show({ is: 'asking', digits: '482913', line: null });
		await click(button(notes(), 'Your recovery code'));
		expect(ask.module.stopAsk).toHaveBeenCalledTimes(2);
		expect(part('Recovery code')).toBeDefined();
	});

	it('stops nothing when no ask shows', async () => {
		notSetUp();
		await open();
		await click(button(notes(), 'Your recovery code'));
		expect(ask.module.stopAsk).not.toHaveBeenCalled();
	});

	it.for([
		[UNFINISHED, 'ended', "Setup didn't finish."],
		[NO_KEY, 'noKey', "Couldn't set up this device."]
	] as const)(
		'after an ask that failed with "%s", shows the line with no digits, and the first way has the dark border',
		async ([line, why, bold]) => {
			notSetUp();
			await open();
			show({ is: 'failed', why, line });
			expect(notes().querySelector('.code')).toBeNull();
			expect(notes().querySelector('.wait')).toBeNull();
			const alert = notes().querySelector('.err')!;
			expect(text(alert)).toBe(line);
			expect(text(alert.querySelector('b'))).toBe(bold);
			const probe = document.createElement('i');
			probe.style.color = 'var(--bad)';
			target!.append(probe);
			expect(getComputedStyle(alert).color).toBe(getComputedStyle(probe).color);
			expect(dark(notes())).toEqual(['Your passkey']);
		}
	);

	it('after an ask that failed, the recovery code has the dark border when no passkey can set the device up', async () => {
		notSetUp({ passkeys: [{ id: mac.id, approves: true, supported: false, deleted: false }] });
		await open();
		show({ is: 'failed', why: 'noKey', line: NO_KEY });
		expect(labels(notes())).toEqual(['Another device', 'Your recovery code', 'How this works']);
		expect(dark(notes())).toEqual(['Your recovery code']);
	});

	it('after a passkey that failed, "Another device" has the dark border, until its press', async () => {
		notSetUp();
		setup.setUpWithPasskey.mockResolvedValue({ step: 'failed', line: LINES.passkey });
		await open();
		await click(button(notes(), 'Your passkey'));
		expect(text(notes().querySelector('.err'))).toBe(LINES.passkey);
		expect(dark(notes())).toEqual(['Another device']);
		await click(button(notes(), 'Another device'));
		expect(notes().querySelector('.err')).toBeNull();
		expect(dark(notes())).toEqual(['Your passkey']);
	});

	it.for([LINES.codeNoKey, LINES.neither])(
		'after a code with the line "%s", the ways show again, and "Another device" has the dark border',
		async (line) => {
			notSetUp();
			setup.setUpFromCode.mockResolvedValue({ step: 'failed', line });
			await open();
			await click(button(notes(), 'Your recovery code'));
			const field = part('Recovery code')!.querySelector('input')!;
			await userEvent.fill(field, '7K3M-QX2P-9F4D-HT6W-B8NZ-C5RA');
			await click(button(part('Recovery code')!, 'Set up this device'));
			expect(part('Recovery code')).toBeUndefined();
			expect(text(notes().querySelector('.err'))).toBe(line);
			expect(dark(notes())).toEqual(['Another device']);
		}
	);
});

describe('the strip of an ask', () => {
	it('shows on a device that is set up, for the oldest ask that another session made', async () => {
		setUp();
		keys.asks = [
			asked('s-here', 'Safari on macOS'),
			asked('s-first', 'Fire"fox\n on Windows'),
			asked('s-later', 'Chrome on Android')
		];
		showStrip();
		expect(text(bar()!.querySelector('span'))).toBe('Firefox on Windows wants to be set up.');
		expect(labels(bar()!)).toEqual(['Set it up', '×']);
		expect(bar()!.querySelector('svg')).toBeNull();
		expect(bar()!.querySelector('.hide')!.getAttribute('aria-label')).toBe('Hide');
		await click(button(bar()!, 'Set it up'));
		expect(openSettings).not.toHaveBeenCalled();
	});

	it("doesn't show an ask of this device, or any on a device that is not set up", () => {
		setUp();
		keys.asks = [asked('s-here', 'Safari on macOS')];
		showStrip();
		expect(bar()).toBeNull();
		notSetUp();
		keys.asks = [fromFirefox];
		flushSync();
		expect(text(bar())).toContain("Encryption is on, but this device isn't set up yet.");
	});

	it('has its place after a device that waits and before the code', () => {
		setUp();
		keys.asks = [fromFirefox];
		keys.problem = { kind: 'less' };
		showStrip();
		expect(labels(bar()!)).toContain('Details');
		keys.problem = { kind: 'waits', device: 'r-android', label: 'Chrome on Android' };
		flushSync();
		expect(labels(bar()!)).toContain('Fix it');
		keys.problem = { kind: 'code' };
		flushSync();
		expect(text(bar())).toContain('Firefox on Windows wants to be set up.');
		keys.asks = [];
		flushSync();
		expect(text(bar())).toContain('Your recovery code has stopped working.');
	});

	it('its close button hides the asks of that device, and brings back no strip that was hidden', async () => {
		setUp();
		keys.problem = { kind: 'code' };
		showStrip();
		await click(bar()!.querySelector('.hide'));
		expect(bar()).toBeNull();

		keys.asks = [asked('s-hidden', 'Chrome on Linux')];
		flushSync();
		expect(text(bar())).toContain('Chrome on Linux wants to be set up.');
		await click(bar()!.querySelector('.hide'));
		expect(bar()).toBeNull();
		// The new digits after three wrong tries are a new ask of the same session.
		keys.asks = [asked('s-hidden', 'Chrome on Linux', 'ask-next')];
		flushSync();
		expect(bar()).toBeNull();
		keys.asks = [];
		flushSync();
		expect(bar()).toBeNull();

		keys.asks = [fromFirefox];
		flushSync();
		expect(text(bar())).toContain('Firefox on Windows wants to be set up.');
	});

	it("goes on from the record of an ask when the page loads, and doesn't load an ask with no record", async () => {
		setUp();
		showStrip();
		await vi.waitFor(() => expect(sync.start).toHaveBeenCalledOnce());
		await new Promise((r) => setTimeout(r, 0));
		expect(ask.module.resumeAsk).not.toHaveBeenCalled();
		void unmount(strip!);
		stripTarget!.remove();

		record.ask = { digits: '482913' };
		showStrip();
		await vi.waitFor(() => expect(ask.module.resumeAsk).toHaveBeenCalledOnce());
	});
});

describe('the popup of an ask', () => {
	const field = () => dialog()!.querySelector('input')!;
	const share = () => button(dialog()!, 'Share key')!;

	async function popup(asks: Ask[] = [fromFirefox]) {
		setUp();
		keys.asks = asks;
		showStrip();
		await click(button(bar()!, 'Set it up'));
		await vi.waitFor(() => expect(dialog()).not.toBeNull());
		flushSync();
	}

	it('"Set it up" opens it for the ask of the strip: the title, the text, the field and two buttons', async () => {
		await popup();
		expect(dialog()!.matches(':modal')).toBe(true);
		expect(dialog()!.getAttribute('aria-label')).toBe('Set up Firefox on Windows?');
		expect(text(dialog()!.querySelector('.text p'))).toBe(
			'Type the six-digit code from that device.'
		);
		expect(labels(dialog()!)).toEqual(['Cancel', 'Share key']);
		expect(share().disabled).toBe(true);
		expect(share().classList.contains('go')).toBe(true);
		expect(document.activeElement).toBe(field());
		expect(field().getAttribute('inputmode')).toBe('numeric');
		expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
	});

	it('the field only takes digits, and shows them as two groups of three', async () => {
		await popup();
		await userEvent.type(field(), '4a8-2');
		expect(field().value).toBe('482');
		await userEvent.type(field(), '9');
		expect(field().value).toBe('482 9');
		expect(ask.module.answerAsk).not.toHaveBeenCalled();
		await userEvent.type(field(), '137');
		expect(field().value).toBe('482 913');
		expect(ask.module.answerAsk).toHaveBeenCalledExactlyOnceWith(fromFirefox, '482913');
		// The space goes with the digit after it.
		await userEvent.keyboard('{Backspace}{Backspace}{Backspace}');
		expect(field().value).toBe('482');
	});

	it('keeps the caret where the person types', async () => {
		await popup();
		await type(field(), '48213');
		field().setSelectionRange(3, 3);
		await userEvent.keyboard('9');
		expect(field().value).toBe('482 913');
		expect(field().selectionStart).toBe(5);
	});

	it('the field takes a paste of "482 913" as six digits', async () => {
		await popup();
		await type(field(), '482 913');
		expect(field().value).toBe('482 913');
		expect(ask.module.answerAsk).toHaveBeenCalledExactlyOnceWith(fromFirefox, '482913');
	});

	it('answers the ask that the session has at each try, and sends nothing while the other device checks', async () => {
		await popup();
		ask.module.answerAsk.mockImplementation(() => {
			ask.say({ is: 'waits' });
			return Promise.resolve();
		});
		await type(field(), '111111');
		expect(ask.module.answerAsk).toHaveBeenCalledExactlyOnceWith(fromFirefox, '111111');

		await type(field(), '482913');
		expect(ask.module.answerAsk).toHaveBeenCalledOnce();
		const next = asked('s-firefox', 'Firefox on Windows', 'ask-next');
		keys.asks = [next];
		say({ is: 'typing', line: MISMATCH });
		await vi.waitFor(() => expect(ask.module.answerAsk).toHaveBeenLastCalledWith(next, '482913'));
		expect(ask.module.answerAsk).toHaveBeenCalledTimes(2);
	});

	it('a wrong code has its line, and a border in the error color until the digits change', async () => {
		await popup();
		ask.module.answerAsk.mockImplementation(() => {
			ask.say({ is: 'typing', line: MISMATCH });
			return Promise.resolve();
		});
		await type(field(), '111111');
		const line = dialog()!.querySelector('[role="alert"]')!;
		expect(text(line)).toBe(MISMATCH);
		expect(field().nextElementSibling).toBe(line);
		expect(field().classList.contains('bad')).toBe(true);
		expect(ask.module.answerAsk).toHaveBeenCalledOnce();
		await userEvent.keyboard('{Backspace}');
		flushSync();
		expect(field().classList.contains('bad')).toBe(false);
		// The same digits again are a new try.
		await userEvent.keyboard('1');
		await vi.waitFor(() => expect(ask.module.answerAsk).toHaveBeenCalledTimes(2));
	});

	it('"Share key" can only be pressed after the other device has confirmed, and leaves the popup open', async () => {
		await popup();
		for (const shown of [
			{ is: 'typing', line: null },
			{ is: 'waits' },
			{ is: 'sharing' }
		] as const) {
			say(shown);
			expect(share().disabled).toBe(true);
		}
		say({ is: 'verified', line: null });
		expect(share().disabled).toBe(false);
		await click(share());
		expect(ask.module.shareKey).toHaveBeenCalledOnce();
		expect(dialog()!.open).toBe(true);
		expect(ask.module.closeAnswer).not.toHaveBeenCalled();
	});

	it('Enter in the field presses "Share key"', async () => {
		await popup();
		say({ is: 'verified', line: null });
		field().focus();
		await userEvent.keyboard('{Enter}');
		expect(ask.module.shareKey).toHaveBeenCalledOnce();
		expect(dialog()!.open).toBe(true);
	});

	it('says that this device cannot share now', async () => {
		await popup();
		say({ is: 'typing', line: CANNOT });
		const line = dialog()!.querySelector('[role="alert"]')!;
		expect(text(line)).toBe(CANNOT);
		expect(text(line.querySelector('b'))).toBe("This device can't share your key right now.");
		expect(share().disabled).toBe(true);
		expect(field().classList.contains('bad')).toBe(false);
	});

	it('closes when the list has taken the version, and gives the focus back', async () => {
		await popup();
		const opener = button(bar()!, 'Set it up')!;
		say({ is: 'verified', line: null });
		say({ is: 'sent' });
		await vi.waitFor(() => expect(dialog()).toBeNull());
		expect(document.activeElement).toBe(opener);
		expect(ask.module.closeAnswer).toHaveBeenCalledOnce();
		expect(ask.watchers()).toBe(0);
	});

	it.for(['Cancel', '{Escape}'])('%s closes it, and ends what it answered', async (how) => {
		await popup();
		say({ is: 'waits' });
		if (how === 'Cancel') await click(button(dialog()!, 'Cancel'));
		else await userEvent.keyboard(how);
		await vi.waitFor(() => expect(dialog()).toBeNull());
		expect(ask.module.closeAnswer).toHaveBeenCalledOnce();
		expect(ask.module.shareKey).not.toHaveBeenCalled();
	});

	it('"set up" in the row of a browser opens it for the ask of that session', async () => {
		setUp();
		keys.asks = [asked('s-other', 'Chrome on Linux'), fromFirefox];
		showStrip();
		await open();
		await click(button(row('Devices', 'Firefox'), 'set up'));
		await vi.waitFor(() => expect(dialog()).not.toBeNull());
		expect(keys.answering).toBeNull();
		expect(dialog()!.getAttribute('aria-label')).toBe('Set up Firefox on Windows?');
		await type(field(), '482913');
		expect(ask.module.answerAsk).toHaveBeenCalledExactlyOnceWith(fromFirefox, '482913');
		await click(button(dialog()!, 'Cancel'));
		await vi.waitFor(() => expect(dialog()).toBeNull());
		expect(document.activeElement).toBe(button(row('Devices', 'Firefox'), 'set up'));
		expect(app.overlay).toBe('settings');
	});

	it('for a browser that has no ask, has the label of its row, and six digits say that it no longer asks', async () => {
		setUp();
		ask.module.answerAsk.mockImplementation(() => {
			ask.say({ is: 'typing', line: GONE });
			return Promise.resolve();
		});
		showStrip();
		await open();
		await click(button(row('Devices', 'Firefox'), 'set up'));
		await vi.waitFor(() => expect(dialog()).not.toBeNull());
		expect(dialog()!.getAttribute('aria-label')).toBe('Set up Firefox on Windows?');
		await type(field(), '482913');
		expect(ask.module.answerAsk).toHaveBeenCalledExactlyOnceWith(null, '482913');
		expect(text(dialog()!.querySelector('[role="alert"]'))).toBe(GONE);
		expect(share().disabled).toBe(true);
	});
});

describe('the third step of "Add another device"', () => {
	const frame = () => part('Add another device')!;
	const field = () => frame().querySelector('input')!;
	const status = () => text(frame().querySelector('[role="status"]'));
	const steps = () => [...frame().querySelectorAll('ol li')].map(text);

	async function add() {
		await open();
		await click(button(part('Passkeys')!, 'Add another device'));
		await vi.waitFor(() => expect(part('Add another device')).toBeDefined());
		flushSync();
	}

	/** The frame is open, and has read the asks. */
	async function answering(before: Ask[] = []) {
		setUp();
		keys.asks = before;
		await add();
		await vi.waitFor(() => expect(field().disabled).toBe(false));
	}

	it('on a device that is set up: the step, the field, and "Share key" before "Copy link"', async () => {
		await answering();
		expect(steps()).toEqual([
			'Scan this code or open the link on your other device.',
			'On the new device, create a passkey.',
			'Type the six-digit code from your other device here.'
		]);
		expect(frame().querySelector('ol')!.nextElementSibling).toBe(field());
		expect(labels(frame())).toEqual(['Share key', 'Copy link', 'Done']);
		expect(button(frame(), 'Share key')!.disabled).toBe(true);
		expect(button(frame(), 'Share key')!.classList.contains('go')).toBe(true);
		expect(status()).toBe('');
		expect(ask.module.readAsks).toHaveBeenCalledOnce();
	});

	it('on a device that is not set up, has two steps and no field', async () => {
		notSetUp();
		await add();
		expect(steps()).toHaveLength(2);
		expect(frame().querySelector('input')).toBeNull();
		expect(labels(frame())).toEqual(['Copy link', 'Done']);
		expect(ask.module.readAsks).not.toHaveBeenCalled();
	});

	it('answers the newest ask of another session that was not there when it opened', async () => {
		const old = asked('s-old', 'Chrome on Linux');
		await answering([old]);
		const first = asked('s-first', 'Firefox on Windows');
		const newest = asked('s-newest', 'Safari on iPhone');
		keys.asks = [old, asked('s-here', 'Safari on macOS', 'ask-mine'), first, newest];
		await type(field(), '482 913');
		expect(field().value).toBe('482 913');
		expect(ask.module.answerAsk).toHaveBeenCalledExactlyOnceWith(newest, '482913');
	});

	it('with no such ask, six digits say that the device no longer asks', async () => {
		const old = asked('s-old', 'Chrome on Linux');
		ask.module.answerAsk.mockImplementation(() => {
			ask.say({ is: 'typing', line: GONE });
			return Promise.resolve();
		});
		await answering([old]);
		await type(field(), '482913');
		expect(ask.module.answerAsk).toHaveBeenCalledExactlyOnceWith(null, '482913');
		expect(status()).toBe(GONE);
		expect(frame().querySelector('[role="status"]')!.nextElementSibling).toBe(
			button(frame(), 'Share key')!.parentElement
		);
	});

	it('shows the lines of an ask in its status line, and "Sent!" with "Done" alone after "Share key"', async () => {
		await answering();
		say({ is: 'typing', line: MISMATCH });
		expect(status()).toBe(MISMATCH);
		expect(field().classList.contains('bad')).toBe(false);
		say({ is: 'verified', line: null });
		expect(status()).toBe('');
		expect(button(frame(), 'Share key')!.disabled).toBe(false);
		await click(button(frame(), 'Share key'));
		expect(ask.module.shareKey).toHaveBeenCalledOnce();

		say({ is: 'sent' });
		expect(status()).toBe('Sent!');
		expect(labels(frame())).toEqual(['Done']);
		expect(button(frame(), 'Done')!.classList.contains('go')).toBe(true);
		expect(frame().querySelector('svg')).toBeNull();
		expect(frame().querySelector('ol')).toBeNull();
		expect(frame().querySelector('input')).toBeNull();
		say({ is: 'typing', line: null });
		expect(status()).toBe('Sent!');

		await click(button(frame(), 'Done'));
		expect(part('Add another device')).toBeUndefined();
		expect(ask.module.closeAnswer).toHaveBeenCalledOnce();
		expect(ask.watchers()).toBe(0);
	});

	it('Esc in the field closes the frame and not settings, and Enter presses "Share key"', async () => {
		await answering();
		say({ is: 'verified', line: null });
		field().focus();
		await userEvent.keyboard('{Enter}');
		expect(ask.module.shareKey).toHaveBeenCalledOnce();
		expect(app.overlay).toBe('settings');
		await userEvent.keyboard('{Escape}');
		flushSync();
		expect(part('Add another device')).toBeUndefined();
		expect(app.overlay).toBe('settings');
		expect(ask.module.closeAnswer).toHaveBeenCalledOnce();
	});

	it.for([
		[
			'has an ask to answer',
			() => {
				keys.asks = [fromFirefox];
			}
		],
		['waits for the other device', () => ask.say({ is: 'waits' })],
		['shows "Sent!"', () => ask.say({ is: 'sent' })]
	] as const)('the end of its link does not close a frame that %s', async ([, change]) => {
		setUp();
		await open();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		button(part('Passkeys')!, 'Add another device')!.click();
		await vi.waitFor(() => expect(part('Add another device')?.querySelector('input')).toBeTruthy());
		await vi.waitFor(() => expect(field().disabled).toBe(false));
		change();
		flushSync();
		vi.advanceTimersByTime(600_000);
		flushSync();
		expect(part('Add another device')).toBeDefined();
	});

	it('the end of its link closes a frame that answers nothing, also when its ask ends later', async () => {
		setUp();
		await open();
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		button(part('Passkeys')!, 'Add another device')!.click();
		await vi.waitFor(() => expect(part('Add another device')?.querySelector('input')).toBeTruthy());
		await vi.waitFor(() => expect(field().disabled).toBe(false));
		keys.asks = [fromFirefox];
		flushSync();
		vi.advanceTimersByTime(600_000);
		flushSync();
		expect(part('Add another device')).toBeDefined();
		keys.asks = [];
		flushSync();
		expect(part('Add another device')).toBeUndefined();
	});
});
