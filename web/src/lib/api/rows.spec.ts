// Node: the build as it ships, with encryption off.

import { describe, expect, it } from 'vitest';

import type { WireNote } from './client';
import { take } from './rows';

const row = (over: Partial<WireNote>): WireNote => ({
	id: 'a',
	title: 'Tides',
	body: 'low tide',
	tags: [],
	created_at: '2026-11-01T00:00:00.000Z',
	updated_at: '2026-11-01T00:00:00.000Z',
	...over
});

describe('rows while encryption is off', () => {
	it("doesn't give the store an encrypted row, and gives it every plaintext row as it was sent", async () => {
		const plain = row({});
		const encrypted = row({
			id: 'b',
			title: '',
			body: '',
			encrypted: true,
			head: 'AQ==',
			head_seq: 0
		});
		expect(await take([plain, encrypted])).toEqual({ notes: [plain], unreadable: ['b'] });
	});
});
