import { describe, expect, it } from 'vitest';

import kat from '../../../../docs/keys.kat.json';

import {
	b64u,
	cleanLabel,
	ecdsaKey,
	encodeAdd,
	encodeRecord,
	encodeVersion,
	hex,
	LABEL,
	parseAdd,
	parseEndProof,
	parseEndSigned,
	parseRecord,
	parseVersion,
	parts,
	recipientId,
	sha256,
	sign,
	signedBytes,
	text,
	unb64u,
	unhex,
	verify,
	type Add,
	type Bytes,
	type Version
} from './encode';
import { utf8Length } from './rules';

const bytes = (s: string): Bytes => unb64u(s)!;
const version1 = text(kat.versions[0]!.bytes);
const version2 = text(kat.versions[1]!.bytes);
const record = text(kat.record.bytes);

function changed(from: string, to: string, source = kat.versions[0]!.bytes): Bytes {
	expect(source).toContain(from);
	return text(source.replace(from, to));
}

describe('base64url', () => {
	it('encodes with no padding and reads its own output', () => {
		for (let length = 0; length < 7; length++) {
			const input = Uint8Array.from({ length }, (_, i) => 251 - 7 * i);
			expect(b64u(input)).not.toContain('=');
			expect(unb64u(b64u(input))).toEqual(input);
		}
		expect(b64u(Uint8Array.of(0xfb, 0xff))).toBe('-_8');
	});

	it('refuses padding, a character outside the alphabet, and bits that are not zero', () => {
		expect(unb64u('QQ')).toEqual(Uint8Array.of(0x41));
		expect(unb64u('QQ==')).toBeNull();
		expect(unb64u('Q+')).toBeNull();
		expect(unb64u('QR')).toBeNull();
		expect(unb64u('Q')).toBeNull();
	});
});

describe('hex', () => {
	it('only reads lowercase digits', () => {
		expect(hex(Uint8Array.of(0, 0xab, 0xff))).toBe('00abff');
		expect(unhex('00abff')).toEqual(Uint8Array.of(0, 0xab, 0xff));
		expect(unhex('00ABFF')).toBeNull();
		expect(unhex('0ab')).toBeNull();
	});
});

describe('a version and a record', () => {
	it('parse and encode to the same bytes', () => {
		for (const bytes of [version1, version2]) {
			const parsed = parseVersion(bytes);
			expect(parsed).not.toBeNull();
			expect(encodeVersion(parsed!)).toEqual(bytes);
		}
		const parsed = parseRecord(record);
		expect(parsed?.wraps.map(([id]) => id)).toEqual(
			parseVersion(version1)!.recipients.map((r) => r.id)
		);
		expect(encodeRecord(parsed!)).toEqual(record);
	});

	it('refuses a space', () => {
		expect(parseVersion(changed('"version":1', '"version": 1'))).toBeNull();
		expect(parseRecord(changed('"n":1', '"n": 1', kat.record.bytes))).toBeNull();
	});

	it('refuses a field out of order', () => {
		expect(parseVersion(changed('"version":1,"prev":null', '"prev":null,"version":1'))).toBeNull();
		expect(
			parseRecord(changed('"list":1,"list_hash"', '"list_hash"', kat.record.bytes))
		).toBeNull();
	});

	it('refuses padding in its base64url', () => {
		const key = parseVersion(version1)!.recipients[0]!.x25519;
		expect(parseVersion(changed(`"${key}"`, `"${key}="`))).toBeNull();
		const check = parseRecord(record)!.check;
		expect(parseRecord(changed(`"${check}"`, `"${check}="`, kat.record.bytes))).toBeNull();
	});

	it('refuses a number with a leading zero, a fraction or an exponent', () => {
		expect(parseVersion(changed('"version":1', '"version":01'))).toBeNull();
		expect(parseVersion(changed('"version":1', '"version":1.0'))).toBeNull();
		expect(parseVersion(changed('"version":1', '"version":1e0'))).toBeNull();
		expect(parseRecord(changed('"n":1', '"n":01', kat.record.bytes))).toBeNull();
	});

	it('refuses an escape in a string', () => {
		expect(parseVersion(changed('Firefox on Linux', 'Firefox on \\u004cinux'))).toBeNull();
		expect(parseVersion(changed('Firefox on Linux', 'Firefox \\"on\\" Linux'))).toBeNull();
		expect(parseVersion(changed('Firefox on Linux', 'Firefox\\non Linux'))).toBeNull();
	});

	it('refuses a field that is missing, one too many, or twice', () => {
		expect(parseVersion(changed('"nonce":"kat-nonce-1",', ''))).toBeNull();
		expect(parseVersion(changed('"version":1,', '"version":1,"more":1,'))).toBeNull();
		expect(parseVersion(changed('"version":1,', '"version":1,"version":1,'))).toBeNull();
		expect(parseRecord(changed('"link":null,', '', kat.record.bytes))).toBeNull();
	});

	it('refuses bytes that are not well-formed UTF-8', () => {
		const broken = Uint8Array.from(version1);
		broken[broken.indexOf(0x46)] = 0xff;
		expect(parseVersion(broken)).toBeNull();
		expect(parseVersion(Uint8Array.of(0xef, 0xbb, 0xbf, ...version1))).toBeNull();
	});

	it('refuses a recipient whose fields do not fit its kind', () => {
		const v = parseVersion(version1)!;
		const [device, passkey, code] = v.recipients as [
			Version['recipients'][0],
			Version['recipients'][0],
			Version['recipients'][0]
		];
		const withRecipients = (...recipients: Version['recipients']) => ({ ...v, recipients });
		const refused = (candidate: Version) => expect(() => encodeVersion(candidate)).toThrow();
		refused(withRecipients({ ...passkey, label: 'a label' }));
		refused(withRecipients({ ...code, label: 'a label' }));
		refused(withRecipients({ ...device, passkey: passkey.passkey }));
		refused(withRecipients({ ...code, passkey: passkey.passkey }));
		refused(withRecipients({ ...device, label: null }));
		refused(withRecipients({ ...passkey, passkey: null }));
		expect(
			parseVersion(changed('"label":null,"passkey":null', '"label":"a","passkey":null'))
		).toBeNull();
	});

	it('refuses a key, a hash or an id of another length', () => {
		const v = parseVersion(version1)!;
		const short = b64u(bytes(v.recipients[0]!.x25519).subarray(1));
		expect(parseVersion(changed(v.recipients[0]!.x25519, short))).toBeNull();
		expect(parseVersion(changed(v.by, v.by.toUpperCase()))).toBeNull();
		const r = parseRecord(record)!;
		expect(parseRecord(changed(r.key_id, r.key_id.slice(2), kat.record.bytes))).toBeNull();
	});
});

describe('what a device adds', () => {
	const wrap: Add = {
		user: kat.user,
		kind: 'wrap',
		key: kat.keys.key_id,
		to: kat.wrap.to.id,
		nonce: 'a nonce',
		by: kat.recipients.device.id,
		bytes: kat.wrap.bytes
	};

	it('parses and encodes to the same bytes', () => {
		const encoded = encodeAdd(wrap);
		expect(new TextDecoder().decode(encoded)).toMatch(/^\{"user":"kat-user","kind":"wrap","key":/);
		expect(parseAdd(encoded)).toEqual(wrap);
	});

	it('refuses a wrap to a key and a link to a recipient', () => {
		expect(() => encodeAdd({ ...wrap, to: kat.keys.key_id })).toThrow();
		expect(() => encodeAdd({ ...wrap, kind: 'link' })).toThrow();
		const link: Add = { ...wrap, kind: 'link', to: kat.keys.key_id, bytes: kat.link.bytes };
		expect(parseAdd(encodeAdd(link))).toEqual(link);
	});
});

describe('cleanLabel', () => {
	it('cuts a label of 70 bytes at a character boundary', () => {
		const label = 'a' + 'é'.repeat(34) + 'b';
		expect(utf8Length(label)).toBe(70);
		const cut = cleanLabel(label);
		expect(cut).toBe('a' + 'é'.repeat(31));
		expect(utf8Length(cut)).toBe(63);
		expect(cleanLabel('😀'.repeat(17))).toBe('😀'.repeat(16));
	});

	it('takes out what the encoding rules out', () => {
		expect(cleanLabel('Chrome "on"\\ And\u0000roid\n\ud800')).toBe('Chrome on Android');
	});
});

describe('signing', () => {
	it('signs a label, a zero byte and the bytes', () => {
		expect(signedBytes(LABEL.list, Uint8Array.of(1, 2))).toEqual(
			Uint8Array.of(...text('ashtwin list v1'), 0, 1, 2)
		);
		expect(parts(text('a'), text('bc'), Uint8Array.of(9))).toEqual(
			Uint8Array.of(0x61, 0, 0x62, 0x63, 0, 9)
		);
	});

	it('gives 64 bytes that only verify under their label', async () => {
		const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
			'sign',
			'verify'
		]);
		const sig = await sign(pair.privateKey, LABEL.record, record);
		expect(sig).toHaveLength(64);
		expect(await verify(pair.publicKey, LABEL.record, record, sig)).toBe(true);
		expect(await verify(pair.publicKey, LABEL.list, record, sig)).toBe(false);
	});

	it('verifies the signed version, the signed record and the approval of the known answers', async () => {
		const v1 = parseVersion(version1)!;
		const device = await ecdsaKey(bytes(v1.recipients.find((r) => r.id === v1.by)!.ecdsa));
		const code = await ecdsaKey(bytes(v1.recipients.find((r) => r.kind === 'code')!.ecdsa));
		const approval = kat.versions[1]!.approval!;
		const cases: [CryptoKey, (typeof LABEL)[keyof typeof LABEL], Bytes, string][] = [
			[device, LABEL.list, version1, kat.versions[0]!.sig],
			[device, LABEL.list, version2, kat.versions[1]!.sig],
			[device, LABEL.record, record, kat.record.sig],
			[code, LABEL.approve, await sha256(version2), approval.sig]
		];
		for (const [key, label, signed, sig] of cases) {
			expect(await verify(key, label, signed, bytes(sig))).toBe(true);
			const other = bytes(sig);
			other[5]! ^= 1;
			expect(await verify(key, label, signed, other)).toBe(false);
		}
		expect(approval.by).toBe(v1.recipients.find((r) => r.kind === 'code')!.id);
	});

	it('verifies the end proof of the known answers', async () => {
		const proof = parseEndProof(text(kat.end.proof))!;
		const signed = parseEndSigned(text(kat.end.signed))!;
		expect(signed).toEqual({ user: kat.user, note: kat.keys.note, through: 6, by: proof.by });
		const device = await ecdsaKey(bytes(kat.recipients.device.ecdsa));
		const over = (nonce: string) => parts(text(nonce), text(kat.end.signed));
		expect(await verify(device, LABEL.end, over(kat.end.nonce), bytes(proof.sig))).toBe(true);
		expect(await verify(device, LABEL.end, over(`${kat.end.nonce}x`), bytes(proof.sig))).toBe(
			false
		);
		expect(await verify(device, LABEL.end, text(kat.end.signed), bytes(proof.sig))).toBe(false);
	});
});

describe('a recipient id', () => {
	it('is the hash of its two public keys, as the known answers have it', async () => {
		for (const r of parseVersion(version2)!.recipients) {
			expect(await recipientId(bytes(r.x25519), bytes(r.ecdsa))).toBe(r.id);
		}
		expect(kat.versions.map((v) => v.sha256)).toEqual([
			b64u(await sha256(version1)),
			b64u(await sha256(version2))
		]);
	});
});
