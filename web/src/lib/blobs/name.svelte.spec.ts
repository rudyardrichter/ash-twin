// The `.svelte` in the name is for browser mode, not Svelte; minting decodes
// the image with `createImageBitmap`, which node doesn't have.

import { describe, expect, it } from 'vitest';

import vectorFile from '../../../../docs/blob-name.vectors.json';

import {
	BLOB_NAME_RE,
	MAX_BLOB_BYTES,
	imageLine,
	imageLineText,
	mintBlobName,
	parseBlobName,
	sniffImage
} from './name';

const vectors = vectorFile.vectors;
const extOf = vectorFile.mime_to_ext as Record<string, string>;

function bytesOf(b64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(b64);
	return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

describe('the shared conformance vectors', () => {
	it('covers all four accepted formats', () => {
		expect(new Set(vectors.map((v) => v.expected_name.split('.')[1]))).toEqual(
			new Set(['png', 'jpg', 'gif', 'webp'])
		);
	});

	it.each(vectors)('mints $expected_name', async (v) => {
		expect(await mintBlobName(bytesOf(v.bytes_b64), v.dpr)).toBe(v.expected_name);
	});

	it.each(vectors)('sniffs $expected_name from its magic bytes alone', (v) => {
		expect(sniffImage(bytesOf(v.bytes_b64))).toBe(extOf[v.type]);
	});

	it.each(vectors)('parses $expected_name back to the size it reserves', (v) => {
		const parsed = parseBlobName(v.expected_name)!;
		expect(parsed).not.toBeNull();
		const css = (px: number) => Math.max(1, Math.round(px / v.dpr));
		expect([parsed.w, parsed.h]).toEqual([css(v.bitmap[0]!), css(v.bitmap[1]!)]);
		expect(v.expected_name.startsWith(parsed.hash)).toBe(true);
	});
});

describe('mintBlobName', () => {
	it('refuses bytes outside the four formats rather than naming them', async () => {
		const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
		expect(await mintBlobName(svg, 1)).toBeNull();
		expect(await mintBlobName(new Uint8Array(), 1)).toBeNull();
	});
});

describe('parseBlobName', () => {
	const hash = 'a'.repeat(32);

	it('normalizes the jpeg spelling minting never writes', () => {
		expect(parseBlobName(`${hash}-4x2.jpeg`)?.ext).toBe('jpg');
		expect(parseBlobName(`${hash}-4x2.jpg`)?.ext).toBe('jpg');
	});

	it('rejects a leading zero, so one size has one address', () => {
		expect(parseBlobName(`${hash}-04x2.png`)).toBeNull();
		expect(parseBlobName(`${hash}-4x02.png`)).toBeNull();
		expect(parseBlobName(`${hash}-0x2.png`)).toBeNull();
	});

	it('rejects everything else the grammar excludes', () => {
		for (const bad of [
			`${hash}-4x2.heic`,
			`${hash}-4x2.svg`,
			`${'a'.repeat(31)}-4x2.png`,
			`${'a'.repeat(33)}-4x2.png`,
			`${'A'.repeat(32)}-4x2.png`,
			`${hash}-123456x2.png`,
			`${hash}-4x.png`,
			`${hash}-4.png`,
			`${hash}-4x2`,
			`${hash}-4x2.png `,
			` ${hash}-4x2.png`
		]) {
			expect(parseBlobName(bad), bad).toBeNull();
		}
	});

	it('takes the widest size the grammar allows', () => {
		expect(parseBlobName(`${hash}-99999x99999.png`)).toMatchObject({ w: 99999, h: 99999 });
	});

	it('agrees with BLOB_NAME_RE', () => {
		expect(BLOB_NAME_RE.test(`${hash}-4x2.png`)).toBe(true);
		expect(BLOB_NAME_RE.test(`${hash}-04x2.png`)).toBe(false);
	});
});

describe('imageLine', () => {
	const name = `${'3f7ac09b41d2e8a600112dd15e93b7ce'}-642x402.png`;

	it('reads the alt and the name off a whole line', () => {
		expect(imageLine(`![teglon sweep](${name})`)).toEqual({
			name,
			alt: 'teglon sweep',
			hash: '3f7ac09b41d2e8a600112dd15e93b7ce',
			w: 642,
			h: 402,
			ext: 'png'
		});
	});

	it('allows an empty alt, parentheses in it, and trailing blanks', () => {
		expect(imageLine(`![](${name})`)?.alt).toBe('');
		expect(imageLine(`![a (b) c](${name})`)?.alt).toBe('a (b) c');
		expect(imageLine(`![a](${name})  \t`)?.name).toBe(name);
	});

	it('is null for anything but a top-level line of its own', () => {
		for (const line of [
			` ![a](${name})`,
			`\t![a](${name})`,
			`- ![a](${name})`,
			`> ![a](${name})`,
			`text ![a](${name})`,
			`![a](${name}) trailing`,
			`![a]t](${name})`,
			`!![a](${name})`,
			`[a](${name})`,
			`![a](https://example.com/${name})`,
			`![a](${name})\n![b](${name})`
		]) {
			expect(imageLine(line), line).toBeNull();
		}
	});
});

describe('imageLineText', () => {
	it('round-trips every line the grammar accepts, bar trailing blanks', () => {
		const name = `${'b'.repeat(32)}-16x9.webp`;
		for (const alt of ['', 'plain', 'a (b) c', 'ünïcode']) {
			const line = `![${alt}](${name})`;
			expect(imageLineText(imageLine(line)!)).toBe(line);
		}
		expect(imageLineText(imageLine(`![a](${name})  `)!)).toBe(`![a](${name})`);
	});
});

describe('MAX_BLOB_BYTES', () => {
	it('is the 10 MiB floor the server promises never to drop below', () => {
		expect(MAX_BLOB_BYTES).toBe(10 * 1024 * 1024);
	});
});
