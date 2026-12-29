import type { Note } from './types';

/** A server row only replaces the store's copy of a `'doc'` field while the
    note has no live doc on this device and the server has every write to
    that field. */
const SOURCE = {
	id: 'row',
	owner: 'row',
	created_at: 'row',
	updated_at: 'row',
	updated_by: 'row',
	seq: 'row',
	private: 'row',
	shared: 'row',
	encrypted: 'row',
	refused: 'row',
	head_seq: 'row',
	ended: 'row',
	images: 'doc',
	title: 'doc',
	titled: 'doc',
	body: 'doc',
	tags: 'doc'
} as const satisfies Record<keyof Note, 'row' | 'doc'>;

type Source = typeof SOURCE;

export type DocField = { [K in keyof Source]: Source[K] extends 'doc' ? K : never }[keyof Source];

export const DOC_FIELDS: readonly DocField[] = (Object.keys(SOURCE) as (keyof Source)[]).filter(
	(k): k is DocField => SOURCE[k] === 'doc'
);

export function keep(
	row: Note,
	local: Pick<Note, DocField>,
	fields: readonly DocField[] = DOC_FIELDS
): Note {
	const note = { ...row };
	for (const f of fields) take(note, local, f);
	return note;
}

/** Doesn't add a key for an optional field that both lack. */
function take<K extends DocField>(note: Pick<Note, DocField>, local: Pick<Note, DocField>, f: K) {
	if (note[f] !== local[f]) note[f] = local[f];
}
