import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { retryAll } from '$lib/auth/session.svelte';
import { refetchWhileCached } from './offline-copy';
import { notes } from './store.svelte';

describe('refetchWhileCached', () => {
	const refetch = vi.fn();
	let stop: () => void;

	beforeEach(() => {
		vi.useFakeTimers();
		stop = refetchWhileCached(refetch);
	});

	afterEach(() => {
		stop();
		notes.cached = false;
		refetch.mockClear();
		vi.useRealTimers();
	});

	it('fetches on online, on a socket return, and every minute while the corpus is the offline copy', () => {
		notes.cached = true;
		window.dispatchEvent(new Event('online'));
		retryAll();
		vi.advanceTimersByTime(60_000);
		expect(refetch).toHaveBeenCalledTimes(3);
	});

	it('fetches nothing when the corpus came from the server', () => {
		window.dispatchEvent(new Event('online'));
		retryAll();
		vi.advanceTimersByTime(60_000);
		expect(refetch).not.toHaveBeenCalled();
	});

	it('stops when told to', () => {
		notes.cached = true;
		stop();
		window.dispatchEvent(new Event('online'));
		retryAll();
		vi.advanceTimersByTime(60_000);
		expect(refetch).not.toHaveBeenCalled();
	});
});
