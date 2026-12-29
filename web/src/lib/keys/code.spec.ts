import { describe, expect, it } from 'vitest';

import { newCode, readCode, showCode } from './code';

const code = Uint8Array.from({ length: 15 }, (_, i) => (i * 37 + 11) & 0xff);

describe('the recovery code', () => {
	it('is 15 bytes, shown as six groups of four', () => {
		expect(newCode()).toHaveLength(15);
		expect(newCode()).not.toEqual(newCode());
		expect(showCode(code)).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/);
		expect(showCode(new Uint8Array(15))).toBe('0000-0000-0000-0000-0000-0000');
		expect(showCode(new Uint8Array(15).fill(0xff))).toBe('ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ');
		expect(showCode(Uint8Array.of(0x08, 0x42, ...new Uint8Array(13)))).toBe(
			'1110-0000-0000-0000-0000-0000'
		);
	});

	it('reads back', () => {
		expect(readCode(showCode(code))).toEqual(code);
		for (let i = 0; i < 20; i++) {
			const random = newCode();
			expect(readCode(showCode(random))).toEqual(random);
		}
	});

	it('reads lower case, dashes and spaces, `O` as 0, and `I` and `l` as 1', () => {
		const ones = Uint8Array.of(0x08, 0x42, ...new Uint8Array(13));
		expect(readCode('1110-0000-0000-0000-0000-0000')).toEqual(ones);
		expect(readCode(' iLl0 oooo OOOO 0000-0000 0000 ')).toEqual(ones);
		expect(readCode('il1ooooooooooooooooooooo')).toEqual(ones);
		expect(readCode(showCode(code).toLowerCase().replace(/-/g, ' '))).toEqual(code);
	});

	it('answers nothing for any other text', () => {
		expect(readCode('')).toBeNull();
		expect(readCode('0000-0000-0000-0000-0000-000')).toBeNull();
		expect(readCode('0000-0000-0000-0000-0000-00000')).toBeNull();
		expect(readCode('U000-0000-0000-0000-0000-0000')).toBeNull();
		expect(readCode('0000_0000_0000_0000_0000_0000')).toBeNull();
	});
});
