// A false value for each field of a row and of the `GET /api/neighbors`
// response. Each value has the type the parser accepts, so only the code that
// reads the field can reject it.

import { base64 } from '$lib/api/base64';
import type { WireNote } from '$lib/api/client';

import { USER } from './encrypted-testing';

export const STRANGER = 'u-mallory';
const LONG_AGO = '1999-01-01T00:00:00.000Z';

export type RowLie = (row: WireNote, other: WireNote) => unknown;

export const ROW_LIES: Record<string, RowLie> = {
	id: (_row, other) => other.id,
	owner: () => STRANGER,
	title: () => 'a title of the server',
	body: () => 'a body of the server',
	tags: () => ['of-the-server'],
	created_at: () => LONG_AGO,
	updated_at: () => LONG_AGO,
	updated_by: () => STRANGER,
	titled: (row) => row.titled === false,
	seq: (row) => (row.seq ?? 0) + 7,
	private: (row) => row.private !== true,
	shared: (row) => row.shared !== true,
	encrypted: (row) => row.encrypted !== true,
	head: (row, other) => other.head ?? row.head ?? base64(new Uint8Array(48)),
	head_seq: (row) => (row.head_seq ?? 0) + 1,
	ended: () => ({ through: 0, nonce: 'a nonce of the server', proof: base64(new Uint8Array(70)) })
};

export const NEIGHBORS_LIES: Record<string, (titles: string[]) => unknown> = {
	me: () => STRANGER,
	stubs: (titles) =>
		titles.map((title, i) => ({ id: `stub-${i}`, title, owner: STRANGER, to: [] })),
	people: () => [{ id: USER, handle: 'mallory', hue: 0 }]
};
