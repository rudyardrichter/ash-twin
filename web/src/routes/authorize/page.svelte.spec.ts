import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Approval, approvalWarnings, AuthError } from '$lib/auth/apert';
import '$lib/styles/tokens.css';

import Page from './+page.svelte';

const fake = vi.hoisted(() => ({
	oauth: { inspect: vi.fn(), approve: vi.fn(), deny: vi.fn() }
}));
vi.mock('$lib/auth/auth', async (original) => ({
	...(await original<typeof import('$lib/auth/auth')>()),
	auth: fake
}));

const QUERY = '?client_id=https%3A%2F%2Fclaude.example%2Fid&state=a%2Bb';
const BACK = 'http://localhost:5555/callback?code=c';

const ask: Approval = {
	account: { handle: 'dev', display_name: 'Dev Person' },
	client: { id: 'https://claude.example/id', name: 'Claude <b>', host: 'claude.example' },
	redirect_host: 'localhost',
	resource: '/mcp',
	description: 'Read your notes.',
	grant_expires_in: 365 * 86_400,
	warnings: ['confirm_you_started_this', 'local_app']
};
const signedOut = () => new AuthError(401, 'unauthenticated', 'sign in first');

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;
let went: string[] = [];
let url = '';

function hold(e: NavigateEvent) {
	if (e.destination.sameDocument) return;
	e.preventDefault();
	went.push(e.destination.url);
}

const text = () => (target!.textContent ?? '').replace(/\s+/g, ' ');
const button = (label: string) =>
	[...target!.querySelectorAll('button')].find((b) => b.textContent.trim() === label);

function open() {
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(Page, { target });
}

async function asked() {
	fake.oauth.inspect.mockResolvedValue({ ask });
	open();
	await vi.waitFor(() => expect(button('Connect with a passkey')).toBeDefined());
}

const login = `/login?next=${encodeURIComponent(`/authorize${QUERY}`)}`;
const wentTo = async (want: string) => {
	await vi.waitFor(() => expect(went).toEqual([new URL(want, location.origin).href]));
};

beforeEach(() => {
	went = [];
	url = location.href;
	history.replaceState(null, '', `/authorize${QUERY}`);
	navigation.addEventListener('navigate', hold);
});

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
	navigation.removeEventListener('navigate', hold);
	history.replaceState(null, '', url);
	vi.resetAllMocks();
});

describe('the page that connects an app', () => {
	it('shows who asks, for what, and every warning, with the name as text', async () => {
		await asked();
		expect(fake.oauth.inspect).toHaveBeenCalledExactlyOnceWith(QUERY);
		expect(target!.querySelector('h1 bdi')!.textContent).toBe('Claude <b>');
		for (const shown of [
			ask.description,
			'claude.example',
			'localhost',
			'Dev Person (@dev)',
			'an app on this computer (localhost)',
			'up to 365 days',
			approvalWarnings.confirm_you_started_this,
			approvalWarnings.local_app
		])
			expect(text()).toContain(shown);
	});

	it('approves what it showed, and goes back to the app', async () => {
		await asked();
		const to = { url: BACK, host: 'localhost', automatic: true };
		fake.oauth.approve.mockResolvedValue({ return: to });
		button('Connect with a passkey')!.click();
		await wentTo(BACK);
		expect(fake.oauth.approve).toHaveBeenCalledExactlyOnceWith(QUERY, ask);
	});

	it('goes back to the app when the person says no', async () => {
		await asked();
		const to = { url: BACK, host: 'localhost', automatic: true };
		fake.oauth.deny.mockResolvedValue(to);
		button("Don't connect")!.click();
		await wentTo(BACK);
		expect(fake.oauth.approve).not.toHaveBeenCalled();
	});

	it("says that a refused app wasn't connected, and links back to it", async () => {
		const to = { url: BACK, host: 'localhost', automatic: false };
		fake.oauth.inspect.mockResolvedValue({ return: to });
		open();
		await vi.waitFor(() => expect(target!.querySelector('a')?.href).toBe(BACK));
		expect(text()).toContain("The app wasn't connected.");
		expect(went).toEqual([]);
	});

	it('shows the code for an app that has no browser', async () => {
		await asked();
		fake.oauth.approve.mockResolvedValue({ paste: 'the-code' });
		button('Connect with a passkey')!.click();
		await vi.waitFor(() => expect(text()).toContain('the-code'));
	});

	it('keeps the request when the person closes the passkey prompt', async () => {
		await asked();
		fake.oauth.approve.mockRejectedValue(new AuthError(0, 'cancelled', 'closed'));
		button('Connect with a passkey')!.click();
		await vi.waitFor(() => expect(button('Connect with a passkey')!.disabled).toBe(false));
		flushSync();
		expect(target!.querySelector('[role="alert"]')).toBeNull();
	});

	it('signs the person in first, and comes back', async () => {
		fake.oauth.inspect.mockRejectedValue(signedOut());
		open();
		await wentTo(login);
	});

	it('says what to do about an app that the server does not know', async () => {
		fake.oauth.inspect.mockRejectedValue(new AuthError(400, 'unknown_client', 'no'));
		open();
		await vi.waitFor(() => expect(text()).toContain("This app isn't on the server's list."));
		expect(button('Connect with a passkey')).toBeUndefined();
	});
});
