// The client mints note ids, and lists each one here until the server
// confirms its note. A doc for a listed id connects with `?create=1`, which
// makes the server create the row; any other id gets a 404, so a mistyped
// note URL doesn't create a note. `refresh()` reads a listed note missing
// from a corpus fetch as an undelivered create, not a deletion.

import { onWipeElsewhere, signedOutElsewhere } from '$lib/auth/session.svelte';

import { SharedList } from './shared-list';

const KEY = 'ashtwin:minted';

/** Crockford base32, lowercase, the id alphabet the server accepts. */
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** A lowercase ULID, which sorts by mint time. */
export function newNoteId(): string {
	const out: string[] = [];
	let ms = Date.now();
	for (let i = 0; i < 10; i++) {
		out.push(ALPHABET[ms % 32]!);
		ms = Math.floor(ms / 32);
	}
	out.reverse();
	// 32 divides 256, so the modulo is unbiased.
	for (const byte of randomBytes(16)) out.push(ALPHABET[byte % 32]!);
	return out.join('');
}

export function mintedAt(id: string): string | null {
	let ms = 0;
	for (const c of id.slice(0, 10).toLowerCase()) {
		const d = ALPHABET.indexOf(c);
		if (d < 0) return null;
		ms = ms * 32 + d;
	}
	return id.length === 26 ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : null;
}

/**
 * Unlike `randomUUID`, `getRandomValues` works outside a secure context, as
 * when ashtwin is served over plain http from a LAN or Tailscale address.
 */
function randomBytes(n: number): Uint8Array {
	const c = globalThis.crypto;
	if (typeof c?.getRandomValues === 'function') return c.getRandomValues(new Uint8Array(n));
	return Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
}

const list = new SharedList(KEY);
/** A mark that only this tab had would be gone at the next load, and the
    server would then create the note public. */
const privately = new SharedList(`${KEY}:private`, true);
const mine = new Map<string, boolean>();

// Another tab's load forgets a minted id whose doc is empty in IndexedDB, such
// as the blank note this page has open. This page marks it again, or typing
// into the note wouldn't create it. After a wipe in another tab, this page
// must not put any id back.
list.onChange(({ removed, own }) => {
	if (own || signedOutElsewhere()) return;
	for (const id of removed) {
		const priv = mine.get(id);
		if (priv !== undefined) markMinted(id, priv);
	}
});
onWipeElsewhere(() => mine.clear());

// Another tab forgets an id and then its private mark. When the handler above
// marks the id again, this page's copy can still have the removed mark.
privately.onChange(({ removed, own }) => {
	if (own || signedOutElsewhere()) return;
	for (const id of removed) if (mine.get(id) === true) privately.add(id);
});

const gone = new Set<string>();

/** Record that this client minted `id`, so its doc declares create intent
    until the server confirms the note. With `priv`, the server creates the
    note private. False, and the id isn't minted, when the server deleted the
    note or storage has the id but refused the private mark. */
export function markMinted(id: string, priv = false): boolean {
	if (gone.has(id)) return false;
	// Mark it private first, since another tab opens the socket as soon as it
	// reads the id.
	const marked = !priv || privately.add(id);
	list.add(id);
	// If only this page has the private mark, only this page may have the id,
	// so no reload or other tab can create the note public.
	if (!marked && list.stored(id)) {
		forgetMinted([id]);
		return false;
	}
	mine.set(id, priv);
	return true;
}

/** A gone id isn't minted, even while storage refuses to remove it. */
export function isMinted(id: string): boolean {
	return list.has(id) && !gone.has(id);
}

/** A tab can read another tab's minted id before the storage event for its
    private mark. */
export function mintedPrivate(id: string): boolean {
	return privately.hasNow(id) || mine.get(id) === true;
}

export function mintedNow(id: string): boolean {
	return list.hasNow(id);
}

export function mintedIds(): string[] {
	return list.ids().filter((id) => !gone.has(id));
}

/** Also when another tab forgot an id. */
export function onMintedForgotten(f: () => void): void {
	list.onChange(({ removed }) => {
		if (removed.length > 0) f();
	});
}

/** The server deleted these notes, so a capture that has one open doesn't
    mint its id again. */
export function forgetGone(ids: Iterable<string>): void {
	const heard = [...ids].filter((id) => !gone.has(id));
	if (heard.length === 0) return;
	for (const id of heard) gone.add(id);
	forgetMinted(gone);
}

export function mintedGone(id: string): boolean {
	return gone.has(id);
}

/** Call when the server has confirmed these ids, or there was nothing to
    deliver. */
export function forgetMinted(done: Iterable<string>): void {
	const ids = [...done];
	for (const id of ids) mine.delete(id);
	list.delete(ids);
	privately.delete(ids);
}
