import { describe, expect, it } from 'vitest';

import { cachesBlob } from './cache';

const HASH = '0123456789abcdef0123456789abcdef';

describe('the requests that the service worker answers from the image cache', () => {
	it('takes the name of a line', () => {
		expect(cachesBlob(`/api/blobs/${HASH}-640x480.png`)).toBe(true);
		expect(cachesBlob(`/api/blobs/${HASH}-4x2.jpg`)).toBe(true);
	});

	it('does not take an encrypted image', () => {
		expect(cachesBlob(`/api/blobs/${HASH}.enc`)).toBe(false);
	});

	it('does not take another route', () => {
		expect(cachesBlob('/api/notes')).toBe(false);
		expect(cachesBlob(`/api/notes/${HASH}-640x480.png`)).toBe(false);
		expect(cachesBlob('/api/blob')).toBe(false);
	});
});
