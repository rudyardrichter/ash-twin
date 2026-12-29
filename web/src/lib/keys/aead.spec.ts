import { describe, expect, it } from 'vitest';

import kat from '../../../../docs/keys.kat.json';

import {
	askKeys,
	codeAnchorKey,
	confirmation,
	confirms,
	decrypt,
	encrypt,
	hasCheck,
	headKey,
	hkdfKey,
	imageKey,
	keyCheck,
	keyId,
	keyIdOf,
	link,
	noteKey,
	openAnchor,
	openLink,
	openMessage,
	openWrap,
	openWrapWith,
	outputId,
	passkeyAnchorKey,
	sealAnchor,
	sealMessage,
	valueKey,
	wrap,
	wrapChecks,
	wrapSenderKey,
	type Value
} from './aead';
import { anchorPlain, b64u, parseRecord, sealed, text, unb64u, unhex, type Bytes } from './encode';
import { LOW_ORDER, toLittleEndian, x25519 } from './x25519';

const bytes = (s: string): Bytes => unb64u(s)!;
const raw = async (key: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', key));
const x25519Key = (pkcs8: string) =>
	crypto.subtle.importKey('pkcs8', bytes(pkcs8), 'X25519', false, ['deriveBits']);
const flipped = (b: Bytes, at: number) => b.map((x, i) => (i === at ? x ^ 1 : x));

const k = kat.keys;
const userKeyBytes = bytes(k.user_key);
const userKey = await hkdfKey(userKeyBytes);

describe('the keys of a user key', () => {
	it('match the known answers', async () => {
		expect(await keyId(userKey)).toBe(k.key_id);
		expect(await keyCheck(userKey, bytes(k.list_hash))).toEqual(bytes(k.check));
		expect(await raw(await noteKey(userKey, k.note, true))).toEqual(bytes(k.note_key));
		expect(await raw(await headKey(userKey, true))).toEqual(bytes(k.head_key));
		expect(await raw(await imageKey(userKey, true))).toEqual(bytes(k.image_key));
	});

	it('are not extractable unless a spec asks', async () => {
		expect((await noteKey(userKey, k.note)).extractable).toBe(false);
		expect((await headKey(userKey)).extractable).toBe(false);
		expect((await imageKey(userKey)).extractable).toBe(false);
		expect(userKey.extractable).toBe(false);
	});

	it('only pass the check of one list version', async () => {
		expect(await hasCheck(userKeyBytes, bytes(k.list_hash), bytes(k.check))).toBe(true);
		const other = bytes(kat.versions[1]!.sha256);
		expect(await hasCheck(userKeyBytes, other, bytes(k.check))).toBe(false);
		expect(await hasCheck(bytes(kat.link.newer), bytes(k.list_hash), bytes(k.check))).toBe(false);
	});
});

describe('an encrypted value', () => {
	const what = (v: (typeof kat.values)[number]): Value =>
		v.kind === 'image'
			? { kind: 'image' }
			: v.kind === 'update'
				? { kind: 'update', note: v.note! }
				: { kind: v.kind as 'state' | 'head', note: v.note!, through: v.through! };

	it('has one known answer for each row of the table', async () => {
		expect(kat.values.map((v) => v.kind)).toEqual(['update', 'state', 'head', 'image']);
		for (const v of kat.values) {
			const key = await valueKey(userKey, what(v));
			expect(await decrypt(key, what(v), bytes(v.bytes))).toEqual(bytes(v.plain));
			expect(await encrypt(key, k.key_id, what(v), bytes(v.plain), bytes(v.nonce))).toEqual(
				bytes(v.bytes)
			);
		}
	});

	it('has a known image field, which only decrypts for its note, its name and the note key', async () => {
		const f = kat.field;
		const field: Value = { kind: 'field', note: f.note, name: f.name };
		const key = await valueKey(userKey, field);
		const plain = await decrypt(key, field, bytes(f.bytes));
		expect(plain).toEqual(bytes(f.plain));
		expect(plain).toHaveLength(32);
		expect(plain!.subarray(0, 16)).toEqual(unhex(f.encrypted_hash));
		expect(plain!.subarray(16)).toEqual(unhex(f.plain_hash));
		expect(await encrypt(key, k.key_id, field, bytes(f.plain), bytes(f.nonce))).toEqual(
			bytes(f.bytes)
		);

		const elsewhere: Value = { ...field, note: 'another-note' };
		expect(await decrypt(await valueKey(userKey, elsewhere), elsewhere, bytes(f.bytes))).toBeNull();
		expect(await decrypt(key, elsewhere, bytes(f.bytes))).toBeNull();
		const renamed: Value = {
			...field,
			name: f.name.replace(/.$/, f.name.endsWith('0') ? '1' : '0')
		};
		expect(await decrypt(key, renamed, bytes(f.bytes))).toBeNull();
		expect(await decrypt(await imageKey(userKey), field, bytes(f.bytes))).toBeNull();
		expect(await decrypt(await imageKey(userKey), { kind: 'image' }, bytes(f.bytes))).toBeNull();
	});

	it('decrypts to the bytes that were encrypted, with the key id after its version byte', async () => {
		const state: Value = { kind: 'state', note: 'n1', through: 4 };
		const key = await valueKey(userKey, state);
		const plain = text('the whole state');
		const value = await encrypt(key, k.key_id, state, plain);
		expect(value[0]).toBe(1);
		expect(value.subarray(1, 9)).toEqual(unhex(k.key_id));
		expect(keyIdOf(value)).toBe(k.key_id);
		expect(await decrypt(key, state, value)).toEqual(plain);
		expect(await encrypt(key, k.key_id, state, plain)).not.toEqual(value);
	});

	it('fails for a changed byte, a wrong note id, a wrong kind and a wrong `through`', async () => {
		const state: Value = { kind: 'state', note: 'n1', through: 4 };
		const key = await valueKey(userKey, state);
		const value = await encrypt(key, k.key_id, state, text('the whole state'));
		for (const at of [9, 21, value.length - 1]) {
			expect(await decrypt(key, state, flipped(value, at))).toBeNull();
		}
		expect(await decrypt(key, { ...state, note: 'n2' }, value)).toBeNull();
		expect(await decrypt(key, { ...state, through: 5 }, value)).toBeNull();
		expect(await decrypt(key, { kind: 'update', note: 'n1' }, value)).toBeNull();
		const head: Value = { kind: 'head', note: 'n1', through: 4 };
		expect(await decrypt(key, head, value)).toBeNull();
		expect(await decrypt(await valueKey(userKey, head), head, value)).toBeNull();
	});

	it('fails under the key that another key id names', async () => {
		const update: Value = { kind: 'update', note: 'n1' };
		const other = await hkdfKey(bytes(kat.link.newer));
		const keys = new Map([
			[k.key_id, userKey],
			[await keyId(other), other]
		]);
		const value = await encrypt(await valueKey(userKey, update), k.key_id, update, text('x'));
		const moved = Uint8Array.from(value);
		moved.set(unhex(await keyId(other))!, 1);
		const named = keys.get(keyIdOf(moved)!)!;
		expect(named).toBe(other);
		expect(await decrypt(await valueKey(named, update), update, moved)).toBeNull();
		expect(await decrypt(await valueKey(userKey, update), update, moved)).toEqual(text('x'));
	});

	it('refuses a first byte that is not 0x01', async () => {
		const update: Value = { kind: 'update', note: 'n1' };
		const key = await valueKey(userKey, update);
		const value = await encrypt(key, k.key_id, update, text('x'));
		value[0] = 2;
		expect(await decrypt(key, update, value)).toBeNull();
		expect(keyIdOf(value)).toBeNull();
	});
});

describe('a wrap', () => {
	const to = { id: kat.wrap.to.id, x25519: bytes(kat.wrap.to.x25519) };

	it('has the same bytes when it is made twice, and those of the known answer', async () => {
		const made = await wrap(userKeyBytes, kat.user, to);
		expect(made).toHaveLength(80);
		expect(made).toEqual(await wrap(userKeyBytes, kat.user, to));
		expect(made).toEqual(bytes(kat.wrap.bytes));
	});

	it('opens to the user key with the recipient private key', async () => {
		const mine = await x25519Key(kat.wrap.to.x25519_private);
		const opened = await openWrap(bytes(kat.wrap.bytes), mine, kat.user, to.id, k.key_id);
		expect(opened).toEqual(bytes(kat.wrap.opens_to));
		expect(await openWrap(bytes(kat.wrap.bytes), mine, 'another user', to.id, k.key_id)).toBeNull();
		expect(
			await openWrap(flipped(bytes(kat.wrap.bytes), 40), mine, kat.user, to.id, k.key_id)
		).toBe(null);
	});

	it('opens with a shared secret from the second X25519', async () => {
		const sender = await wrapSenderKey(userKeyBytes, to.id);
		expect(sender).toEqual(bytes(kat.wrap.sender_private));
		const secret = x25519(sender, to.x25519);
		expect(await openWrapWith(secret, bytes(kat.wrap.bytes), kat.user, to.id, k.key_id)).toEqual(
			userKeyBytes
		);
	});

	it('passes the check of a whole wrap, and fails it with another sender key', async () => {
		const made = bytes(kat.wrap.bytes);
		expect(await wrapChecks(made, userKeyBytes, kat.user, to)).toBe(true);
		const otherSender = Uint8Array.of(...bytes(kat.x25519.a_public), ...made.subarray(32));
		const secret = x25519(await wrapSenderKey(userKeyBytes, to.id), to.x25519);
		expect(await openWrapWith(secret, otherSender, kat.user, to.id, k.key_id)).toEqual(
			userKeyBytes
		);
		expect(await wrapChecks(otherSender, userKeyBytes, kat.user, to)).toBe(false);
		expect(await wrapChecks(flipped(made, 40), userKeyBytes, kat.user, to)).toBe(false);
		expect(await wrapChecks(made, bytes(kat.link.newer), kat.user, to)).toBe(false);
		expect(await wrapChecks(made, userKeyBytes, 'another user', to)).toBe(false);
	});

	it('is in the record of the known answers for each recipient, and each opens', async () => {
		const record = parseRecord(text(kat.record.bytes))!;
		const owners = [kat.recipients.device, kat.recipients.passkey, kat.recipients.code];
		expect(record.wraps.map(([id]) => id)).toEqual(owners.map((o) => o.id));
		for (const [i, [id, wrapped]] of record.wraps.entries()) {
			const mine = await x25519Key(owners[i]!.x25519_private);
			expect(await openWrap(bytes(wrapped), mine, kat.user, id, record.key_id)).toEqual(
				userKeyBytes
			);
		}
	});

	it('refuses a low-order point as the recipient key and as the sender key', async () => {
		const mine = await x25519Key(kat.wrap.to.x25519_private);
		for (const point of LOW_ORDER) {
			const low = toLittleEndian(point);
			await expect(wrap(userKeyBytes, kat.user, { id: to.id, x25519: low })).rejects.toThrow(
				'low-order'
			);
			const forged = Uint8Array.of(...low, ...bytes(kat.wrap.bytes).subarray(32));
			expect(await openWrap(forged, mine, kat.user, to.id, k.key_id)).toBeNull();
		}
	});
});

describe('a link', () => {
	it('has the same bytes when it is made twice, and those of the known answer', async () => {
		const newer = await hkdfKey(bytes(kat.link.newer));
		const made = await link(newer, userKeyBytes, bytes(kat.link.older_check));
		expect(made).toHaveLength(48);
		expect(made).toEqual(await link(newer, userKeyBytes, bytes(kat.link.older_check)));
		expect(made).toEqual(bytes(kat.link.bytes));
	});

	it('opens to the older key under the newer key and the older check', async () => {
		const newer = await hkdfKey(bytes(kat.link.newer));
		const check = bytes(kat.link.older_check);
		expect(await openLink(newer, bytes(kat.link.bytes), check)).toEqual(bytes(kat.link.opens_to));
		expect(await openLink(userKey, bytes(kat.link.bytes), check)).toBeNull();
		expect(await openLink(newer, bytes(kat.link.bytes), flipped(check, 0))).toBeNull();
	});
});

describe('an anchor', () => {
	const anchors = [
		{ of: kat.anchors.passkey, key: () => passkeyAnchorKey(bytes(kat.anchors.passkey.prf_output)) },
		{ of: kat.anchors.code, key: () => codeAnchorKey(bytes(kat.anchors.code.code)) }
	];

	it('opens with its secret to the known answer, and is made with the same bytes', async () => {
		expect(await outputId(bytes(kat.anchors.passkey.prf_output))).toBe(
			kat.anchors.passkey.output_id
		);
		expect(await raw(await passkeyAnchorKey(bytes(kat.anchors.passkey.prf_output), true))).toEqual(
			bytes(kat.anchors.passkey.key)
		);
		expect(await raw(await codeAnchorKey(bytes(kat.anchors.code.code), true))).toEqual(
			bytes(kat.anchors.code.key)
		);
		for (const { of, key } of anchors) {
			const plain = await openAnchor(await key(), bytes(of.bytes));
			expect(plain).toEqual(anchorPlain.parse(text(of.plain)));
			expect(Object.keys(plain!)).toEqual([
				'x25519',
				'ecdsa',
				'list',
				'list_hash',
				'key_id',
				'check'
			]);
			expect(await sealAnchor(await key(), plain!, bytes(of.nonce))).toEqual(bytes(of.bytes));
		}
	});

	it('has the private keys of its recipient, which open that recipient’s wrap', async () => {
		const record = parseRecord(text(kat.record.bytes))!;
		for (const { of, key } of anchors) {
			const plain = (await openAnchor(await key(), bytes(of.bytes)))!;
			const wrapped = record.wraps.find(([id]) => id === of.recipient)![1];
			const opened = await openWrap(
				bytes(wrapped),
				await x25519Key(plain.x25519),
				kat.user,
				of.recipient,
				plain.key_id
			);
			expect(await hasCheck(opened!, bytes(plain.list_hash), bytes(plain.check))).toBe(true);
			const ecdsa = await crypto.subtle.importKey(
				'pkcs8',
				bytes(plain.ecdsa),
				{ name: 'ECDSA', namedCurve: 'P-256' },
				false,
				['sign']
			);
			expect(ecdsa.type).toBe('private');
		}
	});

	it('fails with a wrong secret and with a changed byte', async () => {
		const passkey = bytes(kat.anchors.passkey.bytes);
		expect(await openAnchor(await anchors[1]!.key(), passkey)).toBeNull();
		expect(await openAnchor(await passkeyAnchorKey(new Uint8Array(32)), passkey)).toBeNull();
		const key = await anchors[0]!.key();
		for (const at of [0, 12, passkey.length - 1]) {
			expect(await openAnchor(key, flipped(passkey, at))).toBeNull();
		}
		const code = bytes(kat.anchors.code.bytes);
		expect(await openAnchor(await codeAnchorKey(new Uint8Array(15)), code)).toBeNull();
		expect(await openAnchor(await anchors[1]!.key(), flipped(code, 20))).toBeNull();
	});
});

describe('the keys of an ask', () => {
	const ask = kat.ask;
	const over = {
		sid: bytes(ask.sid),
		channel: bytes(ask.channel),
		n: bytes(ask.n_message),
		o: bytes(ask.o_message)
	};

	it('are three keys that differ, and match the known answers', async () => {
		const keys = await askKeys(bytes(ask.isk), true);
		const exported = [
			b64u(await raw(keys.confirmO)),
			b64u(await raw(keys.confirmN)),
			b64u(await raw(keys.seal))
		];
		expect(exported).toEqual([ask.confirm_o, ask.confirm_n, ask.seal]);
		expect(new Set(exported).size).toBe(3);
		expect((await askKeys(bytes(ask.isk))).seal.extractable).toBe(false);
	});

	it('give a confirmation that only verifies under its own key, with the parts in their order', async () => {
		const keys = await askKeys(bytes(ask.isk));
		const fromO = await confirmation(keys.confirmO, over);
		expect(fromO).toEqual(bytes(ask.confirmation_o));
		expect(await confirms(keys.confirmO, fromO, over)).toBe(true);
		expect(await confirms(keys.confirmN, fromO, over)).toBe(false);
		expect(await confirms(keys.confirmO, fromO, { ...over, n: over.o, o: over.n })).toBe(false);
		expect(await confirms(keys.confirmO, fromO, { ...over, sid: over.channel })).toBe(false);
		const fromN = await confirmation(keys.confirmN, over);
		expect(fromN).not.toEqual(fromO);
		expect(await confirms(keys.confirmN, fromN, over)).toBe(true);
	});

	it('seal a message that only opens under the seal key', async () => {
		const keys = await askKeys(bytes(ask.isk));
		const message = sealed.parse(text(ask.sealed_plain))!;
		expect(Object.keys(message)).toEqual(['count', 'list', 'list_hash', 'key_id', 'check']);
		expect(await openMessage(keys.seal, bytes(ask.sealed))).toEqual(message);
		const again = await sealMessage(keys.seal, { ...message, count: 2 });
		expect(await openMessage(keys.seal, again)).toEqual({ ...message, count: 2 });
		expect(again.subarray(0, 12)).not.toEqual(
			(await sealMessage(keys.seal, message)).subarray(0, 12)
		);
		expect(await openMessage(keys.seal, flipped(again, 30))).toBeNull();
		const other = await askKeys(new Uint8Array(64));
		expect(await openMessage(other.seal, again)).toBeNull();
	});
});
