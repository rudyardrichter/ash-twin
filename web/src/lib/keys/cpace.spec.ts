import { describe, expect, it } from 'vitest';

import { askKeys, confirmation, confirms, lvCat } from './aead';
import { generator, generatorString, isk, message, newScalar, type Shared } from './cpace';
import { hex, text, unhex, type Bytes } from './encode';
import vectors from './testing/cpace.vectors.json';
import { decodeU, fromLittleEndian } from './x25519';

const bytes = (h: string): Bytes => unhex(h)!;
const x = vectors.exchange;
const shared: Shared = { password: bytes(x.PRS), channel: bytes(x.CI), sid: bytes(x.sid) };
const a = { message: bytes(x.Ya), data: bytes(x.ADa) };
const b = { message: bytes(x.Yb), data: bytes(x.ADb) };

describe('the string functions of CPace', () => {
	it('prepends a length as the test vectors do', () => {
		const p = vectors.prepend_len;
		expect(hex(lvCat([new Uint8Array(0)]))).toBe(p["prepend_len(b'')"]);
		expect(hex(lvCat([text('1234')]))).toBe(p["prepend_len(b'1234')"]);
		const range = (n: number) => Uint8Array.from({ length: n }, (_, i) => i);
		expect(hex(lvCat([range(127)]))).toBe(p['prepend_len(bytes(range(127)))']);
		expect(hex(lvCat([range(128)]))).toBe(p['prepend_len(bytes(range(128)))']);
	});

	it('joins parts as the test vector of lv_cat does', () => {
		expect(hex(lvCat([text('1234'), text('5'), text(''), text('678')]))).toBe(
			vectors.lv_cat["lv_cat(b'1234',b'5',b'',b'678')"]
		);
	});
});

describe('CPace for X25519 with SHA-512', () => {
	it('makes the generator of the test vectors, the map included', async () => {
		const g = vectors.generator;
		expect(g.H).toBe('SHA-512');
		const string = generatorString(shared);
		expect(hex(string)).toBe(g['generator_string(G.DSI,PRS,CI,sid,H.s_in_bytes)']);
		const hash = new Uint8Array(await crypto.subtle.digest('SHA-512', string)).subarray(0, 32);
		expect(hex(hash)).toBe(g['hash generator string']);
		expect(decodeU(hash)).toBe(fromLittleEndian(bytes(g['decoded field element of 255 bits'])));
		expect(hex(await generator(shared))).toBe(g['generator g']);
		expect(g['generator g']).toBe(x.g);
	});

	it('makes each message of the test vectors', async () => {
		expect(hex(await message(shared, bytes(x.ya)))).toBe(x.Ya);
		expect(hex(await message(shared, bytes(x.yb)))).toBe(x.Yb);
	});

	it('gives both sides the ISK of the test vectors', async () => {
		const sid = bytes(x.sid);
		expect(hex((await isk(sid, bytes(x.ya), 'initiator', a, b))!)).toBe(x.ISK_IR);
		expect(hex((await isk(sid, bytes(x.yb), 'responder', a, b))!)).toBe(x.ISK_IR);
	});

	it('gives another ISK for another password, channel, sid or associated data', async () => {
		const ya = bytes(x.ya);
		const yb = bytes(x.yb);
		const other: Shared[] = [
			{ ...shared, password: text('password') },
			{ ...shared, channel: text('another') },
			{ ...shared, sid: new Uint8Array(16) }
		];
		for (const theirs of other) {
			const mine = { message: await message(shared, ya), data: a.data };
			const them = { message: await message(theirs, yb), data: b.data };
			const left = await isk(shared.sid, ya, 'initiator', mine, them);
			const right = await isk(theirs.sid, yb, 'responder', mine, them);
			expect(left).not.toEqual(right);
		}
		const changed = { ...a, data: text('ADx') };
		expect(hex((await isk(shared.sid, bytes(x.ya), 'initiator', changed, b))!)).not.toBe(x.ISK_IR);
	});

	it('stops for each message that the test vectors say must stop it', async () => {
		const { u, abort } = vectors.low_order;
		for (const [i, point] of u.entries()) {
			const result = await isk(shared.sid, bytes(x.ya), 'initiator', a, {
				message: bytes(point),
				data: b.data
			});
			expect(result === null).toBe(abort.includes(i));
		}
	});

	it('agrees for two devices that have the same digits and empty associated data', async () => {
		const ask: Shared = {
			password: text('004217'),
			channel: lvCat([text('ashtwin ask v1'), text('a user')]),
			sid: crypto.getRandomValues(new Uint8Array(16))
		};
		const [n, o] = [newScalar(), newScalar()];
		const none = new Uint8Array(0);
		const nSide = { message: await message(ask, n), data: none };
		const oSide = { message: await message(ask, o), data: none };
		const atN = await isk(ask.sid, n, 'initiator', nSide, oSide);
		expect(atN).toHaveLength(64);
		expect(await isk(ask.sid, o, 'responder', nSide, oSide)).toEqual(atN);

		const wrong = await message({ ...ask, password: text('004218') }, o);
		const guess = { message: wrong, data: none };
		expect(await isk(ask.sid, o, 'responder', nSide, guess)).not.toEqual(
			await isk(ask.sid, n, 'initiator', nSide, guess)
		);
	});

	it('gives keys under which a confirmation that is sent back does not verify', async () => {
		const keys = await askKeys(bytes(x.ISK_IR));
		const over = { sid: shared.sid, channel: shared.channel, n: a.message, o: b.message };
		const fromO = await confirmation(keys.confirmO, over);
		expect(await confirms(keys.confirmO, fromO, over)).toBe(true);
		expect(await confirms(keys.confirmN, fromO, over)).toBe(false);
	});
});
