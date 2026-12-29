import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notes } from '$lib/notes/store.svelte';

import { Account, Listing } from './account.svelte';
import { AuthError, type User } from './apert';
import type { Known } from './remembered';

const me = vi.hoisted(() => vi.fn());
vi.mock('./auth', async (original) => ({
	...(await original<typeof import('./auth')>()),
	auth: { me }
}));
const device = vi.hoisted(() => ({ remembers: null as Known | null }));
// Spec files running in parallel share localStorage, and a page load doesn't replace
// the user that another file left there.
vi.mock('./remembered', async (original) => ({
	...(await original<typeof import('./remembered')>()),
	remember: ({ id, handle, display_name }: Known) => {
		device.remembers = { id, handle, display_name };
	},
	remembered: () => device.remembers
}));

let account: Account;

const dev: User = {
	id: 'u1',
	handle: 'dev',
	display_name: 'Dev Person',
	created_at: 0,
	disabled_at: null
};
const offline = () => Promise.reject(new AuthError(0, 'network', 'Failed to fetch'));

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
	account = new Account();
	me.mockReset();
	device.remembers = null;
});

afterEach(() => {
	// doesn't leave an armed listener for the next test
	me.mockResolvedValue(null);
	window.dispatchEvent(new Event('online'));
});

describe('the account line', () => {
	it('drops the remembered user when the server answers with an error', async () => {
		device.remembers = { id: 'u1', handle: 'dev' };
		me.mockImplementationOnce(offline).mockRejectedValueOnce(
			new AuthError(502, 'unknown', 'Bad Gateway')
		);
		account.load();
		await settle();
		expect(account.known).toEqual({ id: 'u1', handle: 'dev' });

		window.dispatchEvent(new Event('online'));
		await settle();
		expect(account.known).toBeNull();
	});

	it('loads once the connection returns after a first load offline', async () => {
		me.mockImplementationOnce(offline).mockResolvedValueOnce({ user: dev });
		account.load();
		await settle();
		expect(account.user).toBeNull();

		window.dispatchEvent(new Event('online'));
		await settle();
		expect(me).toHaveBeenCalledTimes(2);
		expect(account.user).toEqual(dev);
	});

	it('shows the remembered user while offline, until the server answers', async () => {
		device.remembers = { id: 'u1', handle: 'dev', display_name: 'Dev Person' };
		me.mockImplementationOnce(offline).mockResolvedValueOnce({ user: dev });
		account.load();
		await settle();
		expect(account.known).toEqual({ id: 'u1', handle: 'dev', display_name: 'Dev Person' });

		window.dispatchEvent(new Event('online'));
		await settle();
		expect(account.user).toEqual(dev);
		expect(account.known).toBeNull();
	});

	it('remembers the user that the server names, and does not replace another one', async () => {
		const stored = () => device.remembers;
		me.mockResolvedValue({ user: dev });
		account.load();
		await settle();
		expect(stored()).toEqual({ id: 'u1', handle: 'dev', display_name: 'Dev Person' });

		me.mockResolvedValue({ user: { ...dev, display_name: 'Dev' } });
		new Account().load();
		await settle();
		expect(stored()).toMatchObject({ id: 'u1', display_name: 'Dev' });

		me.mockResolvedValue({ user: { ...dev, id: 'u2', handle: 'other' } });
		const later = new Account();
		later.load();
		await settle();
		expect(stored()).toMatchObject({ id: 'u1', handle: 'dev' });
		expect(later.user?.id).toBe('u2');
	});

	it('gives the store the user, when the page began with no user remembered', async () => {
		notes.self = null;
		me.mockResolvedValue({ user: dev });
		account.load();
		await settle();
		expect(notes.self).toBe('u1');

		me.mockResolvedValue({ user: { ...dev, id: 'u2', handle: 'other' } });
		new Account().load();
		await settle();
		expect(notes.self).toBe('u1');
	});

	it("doesn't show anyone from a server without auth, which apert reads as undefined", async () => {
		device.remembers = { id: 'u1', handle: 'dev' };
		me.mockResolvedValueOnce(undefined);
		account.load();
		await settle();
		expect(account.user).toBeNull();
		expect(account.known).toBeNull();

		window.dispatchEvent(new Event('online'));
		await settle();
		expect(me).toHaveBeenCalledTimes(1);
	});

	it('asks once for several loads and online events while offline', async () => {
		me.mockImplementation(offline);
		account.load();
		account.load();
		await settle();
		account.load();
		await settle();
		expect(me).toHaveBeenCalledTimes(2);

		me.mockResolvedValue({ user: dev });
		window.dispatchEvent(new Event('online'));
		window.dispatchEvent(new Event('online'));
		await settle();
		expect(me).toHaveBeenCalledTimes(3);
	});
});

describe('a list of the account block', () => {
	interface Row {
		id: string;
	}
	const a: Row = { id: 'a' };
	const b: Row = { id: 'b' };
	const without = (id: string) => (rows: Row[]) => rows.filter((r) => r.id !== id);

	function held() {
		const answers: ((rows: Row[]) => void)[] = [];
		const fetch = vi.fn(() => new Promise<Row[]>((r) => answers.push(r)));
		return { fetch, answers };
	}

	it('takes the answer of the load that began last', async () => {
		const { fetch, answers } = held();
		const list = new Listing(fetch);
		const first = list.load();
		const second = list.load();
		answers[1]!([a, b]);
		answers[0]!([a]);
		await Promise.all([first, second]);
		expect(list.rows).toEqual([a, b]);
	});

	it('has no rows after a load that fails, and says why', async () => {
		const fetch = vi.fn<() => Promise<Row[]>>().mockResolvedValueOnce([a]);
		const list = new Listing(fetch);
		await list.load();
		fetch.mockImplementationOnce(offline);
		await list.load();
		expect(list.rows).toBeNull();
		expect(list.failed).toBe("Couldn't reach the server. Check your connection and try again.");
		fetch.mockResolvedValueOnce([a]);
		await list.load();
		expect(list.rows).toEqual([a]);
		expect(list.failed).toBeNull();
	});

	it('says the server is out of reach when a proxy answers for it', async () => {
		const gateway = () => Promise.reject(new AuthError(502, 'unknown', 'Bad Gateway'));
		const reach = "Couldn't reach the server. Check your connection and try again.";
		const list = new Listing<Row>(gateway);
		await list.load();
		expect(list.failed).toBe(reach);
		list.failed = null;
		await list.change(gateway, without('a'));
		expect(list.failed).toBe(reach);
		await list.change(
			() => Promise.reject(new AuthError(500, 'internal', 'It broke.')),
			without('a')
		);
		expect(list.failed).toBe('It broke.');
	});

	it('keeps its rows when a change fails, and says why until the next change', async () => {
		const list = new Listing(() => Promise.resolve([a, b]));
		await list.load();
		await list.change(() => Promise.reject(new AuthError(429, 'rate_limited', '')), without('a'));
		expect(list.rows).toEqual([a, b]);
		expect(list.failed).toBe('Too many attempts. Wait a minute, then try again.');
		await list.change(() => Promise.resolve(), without('a'));
		expect(list.rows).toEqual([b]);
		expect(list.failed).toBeNull();
	});

	it('says a failure in the words its caller gives', async () => {
		const list = new Listing(() => Promise.resolve([a]));
		await list.load();
		await list.change(
			() => Promise.reject(new AuthError(0, 'credential_exists', '')),
			without('a'),
			() => 'in other words'
		);
		expect(list.failed).toBe('in other words');
	});

	it('says nothing when the person closed the passkey prompt', async () => {
		const list = new Listing(() => Promise.resolve([a]));
		await list.load();
		await list.change(() => Promise.reject(new AuthError(0, 'cancelled', 'closed')), without('a'));
		expect(list.rows).toEqual([a]);
		expect(list.failed).toBe('');
	});

	it('loads again when the server no longer has the row', async () => {
		const fetch = vi.fn<() => Promise<Row[]>>().mockResolvedValueOnce([a, b]);
		const list = new Listing(fetch);
		await list.load();
		fetch.mockResolvedValueOnce([a]);
		await list.change(() => Promise.reject(new AuthError(404, 'not_found', '')), without('b'));
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(list.rows).toEqual([a]);
		expect(list.failed).toBeNull();
	});

	it('keeps a change that an older, slower load would undo, and loads again', async () => {
		const { fetch, answers } = held();
		const list = new Listing(fetch);
		const first = list.load();
		answers[0]!([a, b]);
		await first;
		const slow = list.load();
		await list.change(() => Promise.resolve(), without('b'));
		answers[1]!([a, b]);
		await slow;
		expect(list.rows).toEqual([a]);
		expect(fetch).toHaveBeenCalledTimes(3);
		answers[2]!([a, { id: 'c' }]);
		await vi.waitFor(() => expect(list.rows).toEqual([a, { id: 'c' }]));
	});

	it('does not lose the reload for a row the server no longer has to a change that answers first', async () => {
		const { fetch, answers } = held();
		const list = new Listing(fetch);
		const first = list.load();
		answers[0]!([a, b]);
		await first;
		const gone = list.change(
			() => Promise.reject(new AuthError(404, 'not_found', '')),
			without('a')
		);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
		await list.change(
			() => Promise.resolve(),
			(rows) => rows
		);
		answers[1]!([b]);
		await gone;
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
		answers[2]!([b]);
		await vi.waitFor(() => expect(list.rows).toEqual([b]));
	});
});
