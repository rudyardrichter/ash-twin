import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	flush,
	type Owed,
	probeSession,
	retryAll,
	session,
	signedIn,
	track,
	undelivered,
	watchSync
} from './session.svelte';

function owed(pending: boolean | Promise<boolean>): Owed & { retries: number } {
	return {
		retries: 0,
		pending: () => pending,
		retry() {
			this.retries++;
		}
	};
}

afterEach(() => {
	session.required = false;
	vi.unstubAllGlobals();
});

describe('undelivered', () => {
	it('is only false when nothing owes anything', async () => {
		expect(await undelivered([])).toBe(false);
		expect(await undelivered([owed(false), owed(Promise.resolve(false))])).toBe(false);
	});

	it('is true when any one thing is owed, sync or async', async () => {
		expect(await undelivered([owed(false), owed(true)])).toBe(true);
		expect(await undelivered([owed(false), owed(Promise.resolve(true))])).toBe(true);
	});
});

describe('signedIn', () => {
	it('clears the signal and retries everything tracked until untracked', () => {
		const a = owed(true);
		const b = owed(false);
		const untrackA = track(a);
		const untrackB = track(b);
		session.required = true;
		signedIn();
		expect(session.required).toBe(false);
		expect([a.retries, b.retries]).toEqual([1, 1]);
		untrackA();
		signedIn();
		expect([a.retries, b.retries]).toEqual([1, 2]);
		untrackB();
	});
});

describe('flush', () => {
	const now = async () => {};

	it('retries everything, then reports clean as soon as the check does', async () => {
		const a = owed(false);
		const results = [true, true, false];
		const check = vi.fn(async () => results.shift()!);
		expect(await flush(check, 5000, now, [a])).toBe(true);
		expect(a.retries).toBe(1);
		expect(check).toHaveBeenCalledTimes(3);
	});

	it('reports still owed once the window runs out', async () => {
		const check = vi.fn(async () => true);
		expect(await flush(check, 2000, now, [])).toBe(false);
		expect(check).toHaveBeenCalledTimes(5);
	});
});

describe('watchSync', () => {
	function watched() {
		const probe = vi.fn(async () => {});
		const back = vi.fn();
		let fire: (() => void) | null = null;
		const disarm = vi.fn(() => (fire = null));
		const report = watchSync(probe, back, (f) => {
			fire = f;
			return disarm;
		});
		return { probe, back, disarm, report, fire: () => fire?.() };
	}

	it('probes once per transition to offline, not once per report', () => {
		const w = watched();
		for (const offline of [false, true, true, true, false, false, true, true]) w.report(offline);
		expect(w.probe).toHaveBeenCalledTimes(2);
	});

	it('keeps probing while offline, and stops once back', () => {
		const w = watched();
		w.report(true);
		w.fire();
		w.fire();
		expect(w.probe).toHaveBeenCalledTimes(3);
		w.report(false);
		w.fire();
		expect(w.probe).toHaveBeenCalledTimes(3);
		expect(w.disarm).toHaveBeenCalledTimes(1);
	});

	it('runs the retries on each return from offline, not at boot', () => {
		const w = watched();
		for (const offline of [false, false, true, true, false, false, true, false]) w.report(offline);
		expect(w.back).toHaveBeenCalledTimes(2);
	});
});

describe('retryAll', () => {
	it('retries everything tracked, but not while sign-in is required', () => {
		const a = owed(true);
		const untrack = track(a);
		session.required = true;
		retryAll();
		expect(a.retries).toBe(0);
		session.required = false;
		retryAll();
		expect(a.retries).toBe(1);
		untrack();
	});
});

describe('probeSession', () => {
	it('asks for sign-in on a 401', async () => {
		vi.stubGlobal('fetch', async () => new Response('', { status: 401 }));
		await probeSession();
		expect(session.required).toBe(true);
	});

	it.each([
		['auth is off on this server', async () => new Response(null, { status: 204 })],
		['signed in', async () => new Response('{}', { status: 200 })],
		[
			'offline',
			async () => {
				throw new TypeError('Failed to fetch');
			}
		]
	])('does nothing when %s', async (_, fetch) => {
		vi.stubGlobal('fetch', fetch);
		await probeSession();
		expect(session.required).toBe(false);
	});

	it('does not ask again once sign-in is already required', async () => {
		const fetch = vi.fn(async () => new Response('', { status: 401 }));
		vi.stubGlobal('fetch', fetch);
		session.required = true;
		await probeSession();
		expect(fetch).not.toHaveBeenCalled();
	});
});
