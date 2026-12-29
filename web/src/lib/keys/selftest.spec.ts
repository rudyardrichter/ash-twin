import { describe, expect, it } from 'vitest';

import kat from '../../../../docs/keys.kat.json';

import { ANSWERS, selftest, type Answers } from './selftest';

describe('the known-answer test of a device', () => {
	it('has the answers of docs/keys.kat.json', () => {
		const update = kat.values.find((v) => v.kind === 'update')!;
		expect(ANSWERS).toEqual({
			user: kat.user,
			userKey: kat.keys.user_key,
			listHash: kat.keys.list_hash,
			keyId: kat.keys.key_id,
			check: kat.keys.check,
			to: {
				id: kat.wrap.to.id,
				x25519: kat.wrap.to.x25519,
				x25519Private: kat.wrap.to.x25519_private
			},
			wrap: kat.wrap.bytes,
			newer: kat.link.newer,
			link: kat.link.bytes,
			note: kat.keys.note,
			update: { plain: update.plain, bytes: update.bytes }
		} satisfies Answers);
	});

	it('answers true', async () => {
		expect(await selftest()).toBe(true);
	});

	it('answers false when one constant is changed', async () => {
		const other = (s: string) => (s.startsWith('A') ? 'B' : 'A') + s.slice(1);
		const changes: Answers[] = [
			{ ...ANSWERS, keyId: '0000000000000000' },
			{ ...ANSWERS, check: other(ANSWERS.check) },
			{ ...ANSWERS, listHash: other(ANSWERS.listHash) },
			{ ...ANSWERS, userKey: other(ANSWERS.userKey) },
			{ ...ANSWERS, user: 'another user' },
			{ ...ANSWERS, wrap: other(ANSWERS.wrap) },
			{ ...ANSWERS, to: { ...ANSWERS.to, id: '00000000000000000000000000000000' } },
			{ ...ANSWERS, newer: other(ANSWERS.newer) },
			{ ...ANSWERS, link: other(ANSWERS.link) },
			{ ...ANSWERS, note: 'another note' },
			{ ...ANSWERS, update: { ...ANSWERS.update, plain: 'YW4gdXBkYXRm' } },
			{ ...ANSWERS, userKey: 'not base64url!' }
		];
		for (const changed of changes) expect(await selftest(changed)).toBe(false);
	});
});
