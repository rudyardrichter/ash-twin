import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { describe, expect, it, vi } from 'vitest';

import { fakePeer } from './fake-peers';
import { onSelfKnown, peersOf } from './presence';

const server = vi.hoisted(() => {
	let answer!: (me: { user: { id: string } }) => void;
	const me = new Promise<{ user: { id: string } }>((r) => (answer = r));
	return { me, answer: (id: string) => answer({ user: { id } }) };
});

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => server.me } }));

describe('peersOf', () => {
	it('tells this user’s devices by the stamped id, not by a remembered name', async () => {
		localStorage.clear();
		const ydoc = new Y.Doc();
		ydoc.getText('content').insert(0, 'hi');
		const target = { text: ydoc.getText('content'), awareness: new Awareness(ydoc) };
		fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		fakePeer(target, { id: 'u1', name: 'ada', color: '#39ac99' });
		fakePeer(target, { name: 'ada', color: '#39ac99' });

		expect(peersOf(target.awareness).every((p) => p.own)).toBe(true);
		const known = vi.fn();
		onSelfKnown(known);
		server.answer('u1');
		await vi.waitFor(() => expect(known).toHaveBeenCalled());
		const peers = peersOf(target.awareness);
		expect(peers.filter((p) => !p.own).map((p) => p.name)).toEqual(['ana']);
		expect(peers.filter((p) => p.own)).toHaveLength(2);
	});
});
