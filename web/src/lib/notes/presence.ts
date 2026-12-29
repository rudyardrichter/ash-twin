// The sync server stamps every entry's `user` with the signed-in id, handle and
// hue, so a peer's identity comes from the server, not from the peer.

import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import type { Me } from '$lib/auth/apert';

export interface Peer {
	id: number;
	name: string;
	/** `#rrggbb`. */
	color: string;
	/** This user on another device: a caret only, with no flag and no mark. */
	own: boolean;
	/** When this page first got the client's state. */
	since: number;
	state: { cursor?: { anchor?: unknown; head?: unknown } | null; viewport?: unknown };
}

const HEX = /^#[0-9a-f]{6}$/i;

export const FLAG_MS = 2600;

const firstSeen = new WeakMap<Awareness, Map<number, number>>();

/** This user's id as the sync server stamps it: undefined until /api/auth/me
    returns, null on a server without auth, where every client is this user. */
let myId: string | null | undefined;
let asking = false;
const waiting = new Set<() => void>();

function whoAmI(): string | null | undefined {
	if (myId !== undefined || asking) return myId;
	asking = true;
	const learn = (id: string | null) => {
		myId = id;
		for (const f of waiting) f();
	};
	const later = () => setTimeout(() => (asking = false), 5000);
	// A server without auth returns 204, which apert returns as undefined
	// though its type doesn't allow it. null is a session that lapsed under an
	// open socket, so ask again later.
	import('$lib/auth/auth')
		.then(({ auth }) => auth.me())
		.then(
			(me: Me | null | undefined) => (me === null ? later() : learn(me?.user.id ?? null)),
			later
		);
	return myId;
}

/** A surface that drew everyone as this user's devices can draw again when this runs. */
export function onSelfKnown(f: () => void): () => void {
	waiting.add(f);
	return () => waiting.delete(f);
}

/** An entry with no usable color is skipped; no fallback may draw a person in
    electric. An entry with no id never passed through the server, so it came
    from another tab of this browser. Until this client has its own id,
    everyone counts as its own devices. */
export function peersOf(awareness: Awareness): Peer[] {
	const states = awareness.getStates();
	if (states.size < 2 && !firstSeen.has(awareness)) return [];
	let seen = firstSeen.get(awareness);
	if (!seen) firstSeen.set(awareness, (seen = new Map()));
	for (const id of seen.keys()) if (!states.has(id)) seen.delete(id);
	const me = whoAmI();
	const peers: Peer[] = [];
	states.forEach((state, id) => {
		const user = (state as { user?: { id?: unknown; name?: unknown; color?: unknown } }).user;
		const color = user?.color;
		if (id === awareness.clientID || typeof color !== 'string' || !HEX.test(color)) return;
		const name = typeof user?.name === 'string' ? user.name : '';
		const own = !me || typeof user?.id !== 'string' || user.id === me;
		const since = seen.get(id) ?? Date.now();
		seen.set(id, since);
		peers.push({ id, name, color, own, since, state: state as Peer['state'] });
	});
	return peers;
}

export function indexOf(rel: unknown, text: Y.Text): number | null {
	if (typeof rel !== 'object' || rel === null) return null;
	const abs = Y.createAbsolutePositionFromRelativePosition(
		Y.createRelativePositionFromJSON(rel),
		text.doc!
	);
	return abs?.type === text ? abs.index : null;
}

/** The name is set as an attribute, never as text, because carets are inside
    text that a copy, a contenteditable's read-back or a tap's prefix walk reads. */
export function caretEl(peer: Peer): HTMLElement {
	const caret = document.createElement('span');
	caret.className = 'peer-caret';
	// it's inside the text, where a screen reader would read its name as part of it
	caret.setAttribute('aria-hidden', 'true');
	caret.style.setProperty('--peer', peer.color);
	if (!peer.own) {
		caret.classList.add('named');
		const flag = document.createElement('span');
		flag.className = 'peer-flag';
		flag.dataset.name = peer.name;
		flag.style.animationDelay = `${peer.since + FLAG_MS - Date.now()}ms`;
		caret.append(flag);
	}
	return caret;
}
