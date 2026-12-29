/**
 * A device that fails this known-answer test doesn't make a key.
 */

import {
	decrypt,
	hasCheck,
	hkdfKey,
	keyCheck,
	keyId,
	link,
	noteKey,
	openLink,
	openWrap,
	wrap,
	wrapChecks
} from './aead';
import { b64u, same, unb64u, type Bytes } from './encode';

/** The app's bundle has these few known answers, and not the whole file of them. */
export const ANSWERS = {
	user: 'kat-user',
	userKey: 'tkHOfkSDycMve2gorV8NRu8Jbfq3Uknyn6LxJ2wKLbo',
	listHash: 'DuBEElllMHmuVUMp1w4CJ4X64tyVJXO_bqiMgpLllAc',
	keyId: '8de2d1f117fd7557',
	check: 'HNztOLIGjK9I0fXK13AxWwErr4v5yOtlpcIOVgWhKs8',
	to: {
		id: '3ffe45b0c45336a9a22188ce400c625b',
		x25519: 'fbScuZDR2660DLjeP-wAjne1wDXZFJjPsFqrjEz8dn0',
		x25519Private: 'MC4CAQAwBQYDK2VuBCIEIBZxvfrZCI7feLF-iIhLjHFsEmzCt8PTIXHy9TmHsNra'
	},
	wrap: 'NSZMfDS-fxTYg1NBWafj1cKjwQ38t7Egowv_9l8digVz8cMWZXV16XUxu-TyN8ZzwkAIv5YiZvRVfCobc06ApPaZDYH12flvGk5XX_whTKA',
	newer: 'xBQKU2W-zcwaNsgLZ1PGdf0Q8Ru8mM-HBC0mEGzzZbI',
	link: 'FFMOVfB83RKl1fkuK3pR8YqA7D_JyPY8zOKvAXhR9RMF6WC3uOa6u3ecdY7uZwr2',
	note: 'kat-note',
	update: {
		plain: 'YW4gdXBkYXRl',
		bytes: 'AY3i0fEX_XVXEg5zN7d2c0-Er2XNcKHZonyBIdjZYv1rWVs594UBcHyY-9nbIw'
	}
};

export type Answers = typeof ANSWERS;

class Failed extends Error {}

function bytes(s: string): Bytes {
	const b = unb64u(s);
	if (!b) throw new Failed();
	return b;
}

async function passes(a: Answers): Promise<boolean> {
	const key = bytes(a.userKey);
	const userKey = await hkdfKey(key);
	const check = bytes(a.check);
	const to = { id: a.to.id, x25519: bytes(a.to.x25519) };
	const derived =
		(await keyId(userKey)) === a.keyId &&
		same(await keyCheck(userKey, bytes(a.listHash)), check) &&
		(await hasCheck(key, bytes(a.listHash), check));

	const wrapped = await wrap(key, a.user, to);
	const mine = await crypto.subtle.importKey('pkcs8', bytes(a.to.x25519Private), 'X25519', false, [
		'deriveBits'
	]);
	const opened = await openWrap(wrapped, mine, a.user, to.id, a.keyId);
	const wraps =
		b64u(wrapped) === a.wrap &&
		opened !== null &&
		same(opened, key) &&
		(await wrapChecks(wrapped, key, a.user, to));

	const newer = await hkdfKey(bytes(a.newer));
	const linked = await link(newer, key, check);
	const older = await openLink(newer, linked, check);
	const links = b64u(linked) === a.link && older !== null && same(older, key);

	const update = { kind: 'update', note: a.note } as const;
	const plain = await decrypt(await noteKey(userKey, a.note), update, bytes(a.update.bytes));
	const decrypts = plain !== null && same(plain, bytes(a.update.plain));

	return derived && wraps && links && decrypts;
}

export async function selftest(answers: Answers = ANSWERS): Promise<boolean> {
	try {
		return await passes(answers);
	} catch {
		return false;
	}
}
