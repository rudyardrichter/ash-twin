import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import { messageSync, type WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

import { flush } from '$lib/auth/session.svelte';

import { sync } from './docs-shared.svelte';
import { acquireDoc, applyUpdates, delivered, docSettled, MESSAGE_STORED } from './docs.svelte';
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

afterEach(() => vi.restoreAllMocks());

function deliver(provider: WebsocketProvider, frame: Uint8Array, emitSynced = true) {
	const decoder = decoding.createDecoder(frame);
	const type = decoding.readVarUint(decoder);
	provider.messageHandlers[type]!(encoding.createEncoder(), decoder, provider, emitSynced, type);
}

function frameType(b: Uint8Array): number[] {
	const d = decoding.createDecoder(b);
	const type = decoding.readVarUint(d);
	return type === messageSync ? [type, decoding.readVarUint(d)] : [type];
}

const asks = (sent: Uint8Array[]) =>
	sent.flatMap((b) => {
		const d = decoding.createDecoder(b);
		return decoding.readVarUint(d) === MESSAGE_STORED ? [decoding.readVarUint8Array(d)] : [];
	});

function connected(id: string) {
	vi.spyOn(notes, 'lookUpLinks').mockResolvedValue(null);
	const handle = acquireDoc(id);
	const provider = made.providers.at(-1)!;
	provider.disconnect();
	const sent: Uint8Array[] = [];
	provider.ws = {
		send: (b: Uint8Array) => sent.push(b),
		close: () => {},
		bufferedAmount: 0
	} as never;
	provider.wsconnected = true;
	provider.emit('status', [{ status: 'connected' }]);
	provider.synced = true;
	let echoed = 0;
	const echo = () => {
		const frame = encoding.createEncoder();
		encoding.writeVarUint(frame, MESSAGE_STORED);
		encoding.writeVarUint8Array(frame, asks(sent)[echoed++]!);
		deliver(provider, encoding.toUint8Array(frame));
	};
	return { handle, provider, sent, echo };
}

function step2(provider: WebsocketProvider, emitSynced = true) {
	const frame = encoding.createEncoder();
	encoding.writeVarUint(frame, messageSync);
	syncProtocol.writeSyncStep2(frame, provider.doc);
	deliver(provider, encoding.toUint8Array(frame), emitSynced);
}

const NOT_OWN = { own: false, names: [] };

describe('a doc counts as delivered', () => {
	it('only once the server echoes an ask sent after the edit', () => {
		const { handle, provider, sent, echo } = connected('delivered-ack');
		expect(delivered()).toBe(true);
		provider.doc.getText('content').insert(0, 'kept');
		expect(sent.length).toBeGreaterThan(0);
		expect(delivered()).toBe(false);
		expect(asks(sent)).toHaveLength(1);
		echo();
		expect(delivered()).toBe(true);
		handle.release();
	});

	it('not from an echo asked before a later edit', () => {
		const { handle, provider, sent, echo } = connected('delivered-later');
		provider.doc.getText('content').insert(0, 'one');
		expect(delivered()).toBe(false);
		provider.doc.getText('content').insert(3, ' two');
		expect(delivered()).toBe(false);
		expect(asks(sent)).toHaveLength(1);
		echo();
		expect(delivered()).toBe(false);
		expect(asks(sent)).toHaveLength(2);
		echo();
		expect(delivered()).toBe(true);
		handle.release();
	});

	it('not from a step 2, from the server or another tab', () => {
		const { handle, provider } = connected('delivered-step2');
		provider.doc.getText('content').insert(0, 'kept');
		expect(delivered()).toBe(false);
		step2(provider);
		step2(provider, false);
		expect(delivered()).toBe(false);
		handle.release();
	});

	it('asks again on the next socket when the first closed unanswered', () => {
		const { handle, provider, sent, echo } = connected('delivered-closed');
		provider.doc.getText('content').insert(0, 'kept');
		expect(delivered()).toBe(false);
		provider.wsconnected = false;
		provider.synced = false;
		provider.emit('status', [{ status: 'disconnected' }]);
		expect(delivered()).toBe(false);
		provider.wsconnected = true;
		provider.emit('status', [{ status: 'connected' }]);
		provider.synced = true;
		expect(asks(sent)).toHaveLength(2);
		echo();
		expect(delivered()).toBe(true);
		handle.release();
	});

	it('never, from a server that does not echo, so a sign-out flush runs out and warns', async () => {
		const { handle, provider } = connected('delivered-old-server');
		provider.doc.getText('content').insert(0, 'kept');
		expect(
			await flush(
				async () => !delivered(),
				5000,
				async () => {},
				[]
			)
		).toBe(false);
		handle.release();
	});
});

describe("another tab's edit", () => {
	it('goes out on this socket and counts until the server echoes', () => {
		const { handle, provider, sent, echo } = connected('delivered-relay');
		const other = new Y.Doc();
		other.getText('content').insert(0, 'from the other tab');
		const frame = encoding.createEncoder();
		encoding.writeVarUint(frame, messageSync);
		syncProtocol.writeUpdate(frame, Y.encodeStateAsUpdate(other));
		deliver(provider, encoding.toUint8Array(frame), false);
		expect(provider.doc.getText('content').toString()).toBe('from the other tab');
		const relayed = sent.some((b) => {
			const [type, kind] = frameType(b);
			return type === messageSync && kind === syncProtocol.messageYjsUpdate;
		});
		expect(relayed).toBe(true);
		expect(delivered()).toBe(false);
		echo();
		expect(delivered()).toBe(true);
		handle.release();
	});
});

describe("a connecting tab's whole doc", () => {
	it('relays nothing this doc already holds', () => {
		const { handle, provider, sent, echo } = connected('delivered-bc-step2');
		provider.doc.getText('content').insert(0, 'here already');
		expect(delivered()).toBe(false);
		echo();
		expect(delivered()).toBe(true);
		const before = sent.length;
		step2(provider, false);
		expect(sent.length).toBe(before);
		expect(delivered()).toBe(true);
		handle.release();
	});
});

describe('a stored save', () => {
	it('settles on its own updates while the user keeps typing', () => {
		const { handle, provider, echo } = connected('delivered-save');
		const other = new Y.Doc();
		other.getText('content').insert(0, 'saved');
		const through = applyUpdates('delivered-save', [Y.encodeStateAsUpdate(other)], NOT_OWN)!;
		expect(docSettled('delivered-save', through)).toBe(false);
		provider.doc.getText('content').insert(0, 'typing ');
		echo();
		provider.doc.getText('content').insert(0, 'more ');
		expect(docSettled('delivered-save', through)).toBe(true);
		expect(delivered()).toBe(false);
		handle.release();
	});
});

describe('the offline indicator', () => {
	it('shows as soon as a socket that never connected closes', () => {
		const handle = acquireDoc('offline-never-connected');
		expect(sync.offline).toBe(false);
		made.providers.at(-1)!.disconnect();
		expect(sync.offline).toBe(true);
		handle.release();
		expect(sync.offline).toBe(false);
	});
});
