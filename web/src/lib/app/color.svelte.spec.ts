import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getPrefs, putPrefs, type UserPrefs } from '$lib/api/client';

import { color } from './color.svelte';

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	getPrefs: vi.fn(),
	putPrefs: vi.fn()
}));

const prefs = (p: Partial<UserPrefs> = {}): UserPrefs => ({
	hue: 45,
	toured: true,
	pins: [],
	...p
});

function pending() {
	let answer!: (p: UserPrefs) => void;
	let fail!: (e: Error) => void;
	const promise = new Promise<UserPrefs>((res, rej) => {
		answer = res;
		fail = rej;
	});
	vi.mocked(putPrefs).mockReturnValueOnce(promise);
	return { answer, fail };
}

/** Resets the store to the server's `p`, as on a fresh page. */
async function heard(p: UserPrefs) {
	color.heard = false;
	vi.mocked(getPrefs).mockResolvedValueOnce(p);
	vi.mocked(putPrefs).mockResolvedValueOnce(p);
	await color.togglePin('seed');
}

beforeEach(() => {
	vi.mocked(getPrefs).mockReset();
	vi.mocked(putPrefs).mockReset();
});

describe('pin writes', () => {
	it('fall back to the last answer the server gave, even one too stale to show', async () => {
		await heard(prefs());
		const a = pending();
		const ab = pending();
		const first = color.togglePin('a');
		const second = color.togglePin('b');
		expect(color.pins).toEqual(['a', 'b']);
		a.answer(prefs({ pins: ['a'] }));
		await first;
		expect(color.pins).toEqual(['a', 'b']);
		ab.fail(new Error('offline'));
		await expect(second).rejects.toThrow('offline');
		expect(color.pins).toEqual(['a']);
	});

	it('only revert the pins when they fail, and leave a hue set meanwhile', async () => {
		await heard(prefs());
		const hue = pending();
		const pin = pending();
		const setting = color.set(140);
		const pinning = color.togglePin('x');
		pin.fail(new Error('offline'));
		await expect(pinning).rejects.toThrow('offline');
		expect(color.pins).toEqual([]);
		expect(color.hue).toBe(140);
		hue.answer(prefs({ hue: 140 }));
		await setting;
		expect(color.hue).toBe(140);
	});

	it("wait for the server's list on a page that has not heard it", async () => {
		color.heard = false;
		vi.mocked(getPrefs).mockResolvedValueOnce(prefs({ pins: ['elsewhere'] }));
		vi.mocked(putPrefs).mockImplementationOnce(async (patch) => prefs({ pins: patch.pins }));
		await color.togglePin('here');
		expect(putPrefs).toHaveBeenCalledExactlyOnceWith({ pins: ['elsewhere', 'here'] });
		expect(color.pins).toEqual(['elsewhere', 'here']);
	});

	it('are refused, not guessed, when that list cannot be had', async () => {
		await heard(prefs({ pins: ['kept'] }));
		color.heard = false;
		vi.mocked(getPrefs).mockRejectedValueOnce(new Error('offline'));
		await expect(color.togglePin('new')).rejects.toThrow('offline');
		expect(putPrefs).not.toHaveBeenCalledWith({ pins: ['kept', 'new'] });
		expect(color.pins).toEqual(['kept']);
	});

	it('revert a hue whose own write failed, though a pin write came after it', async () => {
		await heard(prefs());
		const hue = pending();
		const pin = pending();
		const setting = color.set(140);
		const pinning = color.togglePin('x');
		pin.fail(new Error('offline'));
		await expect(pinning).rejects.toThrow('offline');
		expect(color.hue).toBe(140);
		hue.fail(new Error('offline'));
		await expect(setting).rejects.toThrow('offline');
		expect(color.hue).toBe(45);
	});

	it('never fall back to an answer older than one already heard', async () => {
		await heard(prefs());
		const a = pending();
		const ab = pending();
		const first = color.togglePin('a');
		const second = color.togglePin('b');
		ab.answer(prefs({ pins: ['a', 'b'] }));
		await second;
		a.answer(prefs({ pins: ['a'] }));
		await first;
		const abc = pending();
		const third = color.togglePin('c');
		abc.fail(new Error('offline'));
		await expect(third).rejects.toThrow('offline');
		expect(color.pins).toEqual(['a', 'b']);
	});

	it('keep both of two pins clicked before the page heard the server', async () => {
		color.heard = false;
		let fetched!: (p: UserPrefs) => void;
		let stale!: (p: UserPrefs) => void;
		vi.mocked(getPrefs)
			.mockReturnValueOnce(new Promise((r) => (fetched = r)))
			.mockReturnValueOnce(new Promise((r) => (stale = r)));
		vi.mocked(putPrefs).mockImplementation(async (patch) => prefs({ pins: patch.pins }));
		const first = color.togglePin('a');
		const second = color.togglePin('b');
		fetched(prefs());
		await first;
		stale(prefs());
		await second;
		expect(putPrefs).toHaveBeenLastCalledWith({ pins: ['a', 'b'] });
		expect(color.pins).toEqual(['a', 'b']);
	});
});
