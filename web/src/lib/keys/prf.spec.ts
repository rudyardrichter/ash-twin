import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { approvalChallenge } from './assertion';
import { get, PRF_INPUT } from './prf';

const hash = new Uint8Array(32).fill(7);

afterEach(() => vi.unstubAllGlobals());

function stub() {
	const asked = vi.fn(() => Promise.resolve(null));
	vi.stubGlobal('navigator', { credentials: { get: asked } });
	return asked;
}

describe('get, which apert uses for every prompt', () => {
	it('passes a challenge of the server to the browser', async () => {
		const asked = stub();
		const options = { publicKey: { challenge: new Uint8Array(32).fill(1) } };
		await get(options);
		expect(asked).toHaveBeenCalledWith(options);
	});

	it('refuses a challenge that starts with the label of an approval', () => {
		const asked = stub();
		for (const challenge of [approvalChallenge([hash]), approvalChallenge([hash, hash])]) {
			expect(() => get({ publicKey: { challenge } })).toThrow();
			expect(() => get({ publicKey: { challenge: challenge.buffer } })).toThrow();
		}
		expect(asked).not.toHaveBeenCalled();
	});

	it('the PRF input is the constant that every passkey of the app was made with', () => {
		expect(new TextDecoder().decode(PRF_INPUT)).toBe('ashtwin umk v1');
	});
});

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return /\.(ts|svelte)$/.test(entry.name) && !/\.(spec|test|bench)\./.test(entry.name)
			? [path]
			: [];
	});
}

describe('every call of navigator.credentials.get', () => {
	it('is in prf.ts, but for the default of apert that auth.ts replaces', () => {
		const calling = sources('src')
			.filter((path) => !path.includes('/testing/'))
			.filter((path) => readFileSync(path, 'utf8').includes('navigator.credentials.get('));
		expect(calling.sort()).toEqual(['src/lib/auth/apert.ts', 'src/lib/keys/prf.ts']);
		const auth = readFileSync('src/lib/auth/auth.ts', 'utf8');
		expect(auth).toMatch(/createAuth\(\{[^}]*\bget\b/s);
	});
});
