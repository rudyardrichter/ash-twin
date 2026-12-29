import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { describe, expect, it, vi } from 'vitest';

import { fakePeer } from './fake-peers';
import { peersOf } from './presence';

const server = vi.hoisted(() => ({ asked: 0 }));

// A lapsed session's /api/auth/me returns 401, which apert reads as null.
vi.mock('$lib/auth/auth', () => ({
	auth: { me: () => (server.asked++, Promise.resolve(null)) }
}));

describe('peersOf with a lapsed session', () => {
	it('stays unsure, and asks again later, rather than calling everyone its own', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout'] });
		const ydoc = new Y.Doc();
		ydoc.getText('content').insert(0, 'hi');
		const target = { text: ydoc.getText('content'), awareness: new Awareness(ydoc) };
		fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		peersOf(target.awareness);
		await vi.waitFor(() => expect(server.asked).toBe(1));
		peersOf(target.awareness);
		expect(server.asked).toBe(1);
		vi.advanceTimersByTime(5000);
		peersOf(target.awareness);
		await vi.waitFor(() => expect(server.asked).toBe(2));
		vi.useRealTimers();
	});
});
