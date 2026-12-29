import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebsocketProvider } from 'y-websocket';

import { acquireDoc, CONTENT, MESSAGE_ANSWERED, MESSAGE_FOUND } from './docs.svelte';
import { notes } from './store.svelte';

const made = vi.hoisted(() => ({ providers: [] as WebsocketProvider[] }));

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

afterEach(() => vi.useRealTimers());

describe('the found push', () => {
	it('stubs the granted page and meets its owner before any timer runs', () => {
		vi.useFakeTimers();
		const doc = acquireDoc('found-push');
		const provider = made.providers.at(-1)!;
		const frame = encoding.createEncoder();
		encoding.writeVarUint(frame, MESSAGE_FOUND);
		encoding.writeVarString(
			frame,
			JSON.stringify({
				titles: [{ id: 'sg', title: 'Sea glass', owner: 'u-mira', visible: true }],
				people: [{ id: 'u-mira', handle: 'mira', hue: 330 }]
			})
		);
		const decoder = decoding.createDecoder(encoding.toUint8Array(frame));
		const type = decoding.readVarUint(decoder);
		provider.messageHandlers[type]!(encoding.createEncoder(), decoder, provider, true, type);
		expect(notes.linkState('sea glass')).toMatchObject({
			kind: 'stub',
			stub: { id: 'sg', owner: 'u-mira' }
		});
		expect(notes.person('u-mira')).toEqual({ id: 'u-mira', handle: 'mira', hue: 330 });
		doc.release();
	});
});

describe('the answered push', () => {
	afterEach(() => vi.restoreAllMocks());

	it('looks up the title it names', () => {
		const lookUp = vi.spyOn(notes, 'lookUp').mockResolvedValue(null);
		const doc = acquireDoc('answered-push');
		const provider = made.providers.at(-1)!;
		const frame = encoding.createEncoder();
		encoding.writeVarUint(frame, MESSAGE_ANSWERED);
		encoding.writeVarString(frame, 'Sea glass');
		const decoder = decoding.createDecoder(encoding.toUint8Array(frame));
		const type = decoding.readVarUint(decoder);
		provider.messageHandlers[type]!(encoding.createEncoder(), decoder, provider, true, type);
		expect(lookUp).toHaveBeenCalledWith(['Sea glass']);
		doc.release();
	});

	it('is stood in for by a lookup of the links each time the socket syncs', () => {
		const lookUpLinks = vi.spyOn(notes, 'lookUpLinks').mockResolvedValue(null);
		const doc = acquireDoc('synced-links');
		const provider = made.providers.at(-1)!;
		provider.doc.getText(CONTENT).insert(0, 'see [[Sea glass]]');
		provider.emit('sync', [true]);
		expect(lookUpLinks).toHaveBeenLastCalledWith('see [[Sea glass]]');
		provider.emit('sync', [false]);
		provider.emit('sync', [true]);
		expect(lookUpLinks).toHaveBeenCalledTimes(2);
		doc.release();
	});
});
