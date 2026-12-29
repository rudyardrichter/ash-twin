// A parser returns null for the whole value when a field has the wrong type,
// and drops any field it doesn't list. Every number is a safe integer.

import type { Ended } from '$lib/notes/types';

import type { LogEntry, Pulled, Stored, WireNote } from './client';

/** `key` is the id of the person's newest user key, and null when the person
    has no key list. `seq` is the last seq of the note's log. */
export interface Said {
	error?: string;
	seq?: number;
	key?: string | null;
}

const isText = (v: unknown): v is string => typeof v === 'string';
const isFlag = (v: unknown): v is boolean => typeof v === 'boolean';
const isInt = (v: unknown): v is number => Number.isSafeInteger(v);
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const absentOr = <T>(v: unknown, is: (v: unknown) => v is T): v is T | undefined =>
	v === undefined || is(v);

function fields(v: unknown): Record<string, unknown> | null {
	return typeof v === 'object' && v !== null && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;
}

function parseEnded(v: unknown): Ended | null {
	const o = fields(v);
	if (!o || !isInt(o.through) || !isText(o.nonce) || !isText(o.proof)) return null;
	return { through: o.through, nonce: o.nonce, proof: o.proof };
}

export const ROW: ReadonlySet<string> = new Set([
	'id',
	'owner',
	'title',
	'body',
	'tags',
	'created_at',
	'updated_at',
	'updated_by',
	'titled',
	'seq',
	'private',
	'shared',
	'encrypted',
	'head',
	'head_seq',
	'ended'
]);

const present = (v: unknown): number => (v === undefined ? 0 : 1);

export function parseRow(v: unknown): WireNote | null {
	const o = fields(v);
	if (!o) return null;
	const { id, owner, title, body, tags, created_at, updated_at, updated_by, titled, seq } = o;
	const { private: priv, shared, encrypted, head, head_seq } = o;
	const ended = o.ended === undefined ? undefined : parseEnded(o.ended);
	const formed =
		isText(id) &&
		isText(title) &&
		isText(body) &&
		isTexts(tags) &&
		isText(created_at) &&
		isText(updated_at) &&
		(owner === undefined || isText(owner)) &&
		(updated_by === undefined || isText(updated_by)) &&
		(titled === undefined || isFlag(titled)) &&
		(seq === undefined || seq === null || isInt(seq)) &&
		(priv === undefined || isFlag(priv)) &&
		(shared === undefined || isFlag(shared)) &&
		(encrypted === undefined || isFlag(encrypted)) &&
		(head === undefined || isText(head)) &&
		(head_seq === undefined || isInt(head_seq)) &&
		ended !== null;
	if (!formed) return null;
	// Copying each row makes a listing of 10,000 notes 25% slower.
	const named =
		6 +
		present(owner) +
		present(updated_by) +
		present(titled) +
		present(seq) +
		present(priv) +
		present(shared) +
		present(encrypted) +
		present(head) +
		present(head_seq) +
		present(ended);
	let keys = 0;
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	for (const _ in o) keys++;
	const row =
		keys === named ? o : Object.fromEntries(Object.entries(o).filter(([k]) => ROW.has(k)));
	if (ended) row.ended = ended;
	return row as WireNote;
}

export function parseRows(notes: unknown[]): { rows: WireNote[]; refused: string[] } {
	if (notes.every((v) => parseRow(v) === v)) return { rows: notes as WireNote[], refused: [] };
	const rows: WireNote[] = [];
	const refused: string[] = [];
	for (const v of notes) {
		const row = parseRow(v);
		const id = row ? null : fields(v)?.id;
		if (row) rows.push(row);
		else if (isText(id)) refused.push(id);
	}
	return { rows, refused };
}

export function parseListing(v: unknown): { notes: unknown[]; cursor: number } | null {
	const o = fields(v);
	if (!o || !Array.isArray(o.notes) || !isInt(o.cursor)) return null;
	return { notes: o.notes, cursor: o.cursor };
}

export function parseDelta(
	v: unknown
): { notes: unknown[]; tombstones: string[]; cursor: number } | null {
	const o = fields(v);
	if (!o || !Array.isArray(o.notes) || !isTexts(o.tombstones) || !isInt(o.cursor)) return null;
	return { notes: o.notes, tombstones: o.tombstones, cursor: o.cursor };
}

function parseEntry(v: unknown): LogEntry | null {
	const o = fields(v);
	const through = o?.through;
	if (!o || !isInt(o.seq) || !isText(o.tag) || !(through === null || isInt(through))) return null;
	return isText(o.blob) ? { seq: o.seq, tag: o.tag, through, blob: o.blob } : null;
}

export function parsePulled(v: unknown): Pulled | null {
	const o = fields(v);
	if (o?.reset === true) return { reset: true };
	if (!o || o.reset !== undefined || !isInt(o.seq) || !Array.isArray(o.entries)) return null;
	const entries: LogEntry[] = [];
	for (const e of o.entries) {
		const entry = parseEntry(e);
		if (!entry) return null;
		entries.push(entry);
	}
	return { seq: o.seq, entries };
}

export function parseStored(v: unknown): Stored | null {
	const o = fields(v);
	return o && isInt(o.seq) && isText(o.tag) ? { seq: o.seq, tag: o.tag } : null;
}

export function parseSaid(v: unknown): Said | null {
	const o = fields(v);
	if (!o) return null;
	const { error, seq, key } = o;
	const formed =
		absentOr(error, isText) && absentOr(seq, isInt) && (key === null || absentOr(key, isText));
	if (!formed) return null;
	const said: Said = {};
	if (error !== undefined) said.error = error;
	if (seq !== undefined) said.seq = seq;
	if (key !== undefined) said.key = key;
	return said;
}
