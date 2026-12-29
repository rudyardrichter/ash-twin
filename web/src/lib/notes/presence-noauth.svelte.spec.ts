import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { describe, expect, it, vi } from 'vitest';

import { fakePeer } from './fake-peers';
import { onSelfKnown, peersOf } from './presence';

const server = vi.hoisted(() => ({ asked: 0 }));

// On a server without auth, /api/auth/me returns 204, which apert reads as undefined.
vi.mock('$lib/auth/auth', () => ({
	auth: { me: () => (server.asked++, Promise.resolve(undefined)) }
}));

describe('peersOf on a server without auth', () => {
	it('learns that every client is this user, and only asks once', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout'] });
		const ydoc = new Y.Doc();
		ydoc.getText('content').insert(0, 'hi');
		const target = { text: ydoc.getText('content'), awareness: new Awareness(ydoc) };
		fakePeer(target, { id: 'local', name: '', color: '#ac3973' });
		const known = vi.fn();
		onSelfKnown(known);
		peersOf(target.awareness);
		await vi.waitFor(() => expect(known).toHaveBeenCalled());
		vi.advanceTimersByTime(5000);
		expect(peersOf(target.awareness).every((p) => p.own)).toBe(true);
		expect(server.asked).toBe(1);
		vi.useRealTimers();
	});
});
