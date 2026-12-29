import { describe, expect, it } from 'vitest';

import { DOC_FIELDS, keep } from './merge';
import type { Note } from './types';

const row: Note = {
	id: 'a',
	owner: 'mira',
	title: 'Theirs',
	titled: false,
	body: 'theirs',
	tags: ['reef'],
	created_at: '2026-01-01T00:00:00.000Z',
	updated_at: '2026-02-01T00:00:00.000Z',
	updated_by: 'mira',
	seq: 7,
	private: true,
	shared: true,
	encrypted: true,
	head_seq: 6,
	images: { '0123456789abcdef0123456789abcdef': 'dGhlaXJz' }
};

const local: Note = {
	...row,
	owner: 'dev',
	title: 'Mine',
	titled: true,
	body: 'mine',
	tags: ['kelp'],
	updated_at: '2026-03-01T00:00:00.000Z',
	updated_by: 'dev',
	seq: 3,
	private: false,
	shared: false,
	encrypted: false,
	refused: 'proof',
	head_seq: 2,
	ended: { through: 2, nonce: 'n', proof: 'p' },
	images: { fedcba9876543210fedcba9876543210: 'bWluZQ==' }
};

describe('keep', () => {
	it('names the five doc fields', () => {
		expect([...DOC_FIELDS].sort()).toEqual(['body', 'images', 'tags', 'title', 'titled']);
	});

	it('takes the doc fields from the local note and the rest from the row', () => {
		expect(keep(row, local)).toEqual({
			...row,
			title: 'Mine',
			titled: true,
			body: 'mine',
			tags: ['kelp'],
			images: local.images
		});
	});

	it("doesn't add a key for a doc field that neither note has", () => {
		const bare = { ...local };
		delete bare.images;
		const plain = { ...row };
		delete plain.images;
		expect(Object.keys(keep(plain, bare))).not.toContain('images');
	});

	it('only takes the fields it is given from the local note', () => {
		expect(keep(row, local, ['tags'])).toEqual({ ...row, tags: ['kelp'] });
	});

	it('changes neither argument', () => {
		const r = structuredClone(row);
		const l = structuredClone(local);
		keep(r, l);
		expect(r).toEqual(row);
		expect(l).toEqual(local);
	});
});
