// The one file of this directory that the boot path loads, so it imports nothing.

export const ENCRYPTION = true;

/** A note made private stays plaintext, and takes plain images. */
export const ENCRYPTS_EXISTING = false;

export const KEYS_DB = 'ashtwin:keys';

export type Problem =
	| { kind: 'waits'; device: string; label: string | null }
	| { kind: 'less' }
	| { kind: 'code' }
	| null;

/** `code`: the private notes part, which then starts a new recovery code. */
export type SettingsPart = 'private' | 'code' | null;

/** `none`: the server offers no encryption, and this device has `on`. */
export type ReadState = 'waiting' | 'answered' | 'failed' | 'none';

export interface ListedDevice {
	recipient: string;
	label: string;
	/** Seconds. */
	seen: number | null;
	sessions: string[];
	/** It made a user key that this device doesn't have. */
	unshared: boolean;
}

export interface ListedPasskey {
	id: string;
	/** In `passkeys` of the newest version. */
	approves: boolean;
	/** Its recipient has an anchor. */
	supported: boolean;
	/** The account didn't have it at the read that gave the list. */
	deleted: boolean;
}

export interface KeyList {
	read: ReadState;
	/** This device's recipient id while it's set up. */
	device: string | null;
	devices: ListedDevice[];
	passkeys: ListedPasskey[];
	/** Seconds. */
	codeMade: number | null;
}

/** A passkey that the device of an ask made. */
export interface AskPasskey {
	id: string;
	alg: number;
	key: string;
	recipient: { x25519: string; ecdsa: string } | null;
}

export interface AskSent {
	x25519: string;
	ecdsa: string;
	label: string;
	sid: string;
	message: string;
	passkey: AskPasskey | null;
}

/** An ask as `GET /api/keys/asks` gives it. */
export interface Ask extends AskSent {
	id: string;
	/** The public id of the session that made the ask. */
	session: string;
	/** Seconds. */
	made: number;
	failed: number;
	answer?: string;
	confirm?: string;
	sealed?: string;
}

export interface Keys {
	offered: boolean;
	on: boolean;
	setUp: boolean;
	needsSetup: boolean;
	problem: Problem;
	/** The count of user keys that this device has. */
	have: number;
	showPart: SettingsPart;
	list: KeyList;
	/** The public id of the session whose row had "set up" pressed. */
	answering: string | null;
	asks: Ask[];
}

export const NO_LIST: KeyList = {
	read: 'waiting',
	device: null,
	devices: [],
	passkeys: [],
	codeMade: null
};

export const keys = $state<Keys>({
	offered: true,
	on: false,
	setUp: false,
	needsSetup: false,
	problem: null,
	have: 0,
	showPart: null,
	list: NO_LIST,
	answering: null,
	asks: []
});

/** `key`: the device has a new user key. `send`: it can send, and couldn't before.
    `on`: it recorded that the person turned encryption on. */
export type KeyEvent = 'key' | 'send' | 'on';

// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a registry, never rendered
const heard = new Set<(event: KeyEvent) => void>();

export function onKeys(f: (event: KeyEvent) => void): () => void {
	heard.add(f);
	return () => void heard.delete(f);
}

export function tellKeys(event: KeyEvent): void {
	for (const f of [...heard]) f(event);
}

/** The asks that another device made, the oldest first. */
export function otherAsks(): Ask[] {
	const mine = keys.list.devices.find((d) => d.recipient === keys.list.device)?.sessions ?? [];
	return keys.asks.filter((a) => !mine.includes(a.session));
}
