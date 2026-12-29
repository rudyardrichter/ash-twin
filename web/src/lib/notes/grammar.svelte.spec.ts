import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebsocketProvider } from 'y-websocket';

import { acquireDoc, CLOSE_GRAMMAR, GRAMMAR } from './docs.svelte';
import { markMinted, newNoteId } from './minted';

const made = vi.hoisted(() => ({ providers: [] as WebsocketProvider[] }));
const pwa = vi.hoisted(() => ({ serverAhead: vi.fn() }));

vi.mock('$lib/app/pwa', () => pwa);

vi.mock('y-websocket', async (importOriginal) => {
	const m = await importOriginal<typeof import('y-websocket')>();
	class Kept extends m.WebsocketProvider {
		constructor(...args: ConstructorParameters<typeof m.WebsocketProvider>) {
			super(...args);
			made.providers.push(this);
		}
	}
	return { ...m, WebsocketProvider: Kept };
});

afterEach(() => {
	vi.useRealTimers();
	pwa.serverAhead.mockClear();
});

/** Puts the provider between two connection attempts. */
function between(id: string) {
	const doc = acquireDoc(id);
	const provider = made.providers.at(-1)!;
	provider.disconnect();
	provider.shouldConnect = true;
	const close = (code: number) =>
		provider.emit('connection-close', [new CloseEvent('close', { code }), provider]);
	return { doc, provider, close };
}

describe('the sync socket', () => {
	it('names the grammar this code reads', () => {
		const doc = acquireDoc('grammar-url');
		const url = new URL(made.providers.at(-1)!.url);
		expect(url.searchParams.get('grammar')).toBe(GRAMMAR);
		doc.release();
	});

	it('names it beside the create flag of a minted note', () => {
		const id = newNoteId();
		markMinted(id);
		const doc = acquireDoc(id);
		const url = new URL(made.providers.at(-1)!.url);
		expect(url.searchParams.get('grammar')).toBe(GRAMMAR);
		expect(url.searchParams.get('create')).toBe('1');
		doc.release();
	});

	it('stops retrying when the server refuses its grammar, and asks for new code', () => {
		vi.useFakeTimers();
		const { doc, provider, close } = between('grammar-refused');
		close(CLOSE_GRAMMAR);
		expect(provider.shouldConnect).toBe(false);
		expect(pwa.serverAhead).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(60_000);
		expect(provider.shouldConnect).toBe(true);
		doc.release();
	});

	it('keeps retrying after any other close', () => {
		const { doc, provider, close } = between('grammar-dropped');
		close(1006);
		expect(provider.shouldConnect).toBe(true);
		expect(pwa.serverAhead).not.toHaveBeenCalled();
		doc.release();
	});

	it('keeps one pending ask however often it is refused', () => {
		vi.useFakeTimers();
		const { doc, provider, close } = between('grammar-twice');
		const connect = vi.spyOn(provider, 'connect').mockImplementation(() => {});
		close(CLOSE_GRAMMAR);
		vi.advanceTimersByTime(30_000);
		close(CLOSE_GRAMMAR);
		vi.advanceTimersByTime(30_000);
		expect(connect).not.toHaveBeenCalled();
		vi.advanceTimersByTime(30_000);
		expect(connect).toHaveBeenCalledOnce();
		doc.release();
	});

	it('does not reconnect a doc released while it waited', () => {
		vi.useFakeTimers();
		const { doc, provider, close } = between('grammar-released');
		close(CLOSE_GRAMMAR);
		doc.release();
		vi.advanceTimersByTime(60_000);
		expect(provider.shouldConnect).toBe(false);
	});
});
