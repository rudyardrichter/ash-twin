import { describe, expect, it } from 'vitest';

import {
	parseDelta,
	parseListing,
	parsePulled,
	parseRow,
	parseRows,
	parseSaid,
	parseStored
} from './parse';

type Fields = Record<string, unknown>;

const UNSAFE = 2 ** 53;
const STAMP = '2026-11-01T00:00:00.000Z';

const without = (good: Fields, field: string): Fields =>
	Object.fromEntries(Object.entries(good).filter(([name]) => name !== field));

function refuses(parse: (v: unknown) => unknown, good: Fields, wrong: Record<string, unknown[]>) {
	const cases = Object.entries(wrong).flatMap(([field, values]) =>
		values.map((value) => [field, value] as const)
	);
	it.each(cases)('does not take %s as %j', (field, value) => {
		expect(parse({ ...good, [field]: value, unknown: 'x' })).toBeNull();
	});
}

function drops(parse: (v: unknown) => unknown, good: Fields) {
	it('takes each field that it knows, and drops one that it does not', () => {
		expect(parse({ ...good, unknown: 'x', refused: 'keys', images: {} })).toEqual(good);
	});
}

function needs(parse: (v: unknown) => unknown, good: Fields, fields: string[]) {
	it.each(fields)('does not take a value without %s', (field) => {
		expect(parse(without(good, field))).toBeNull();
	});
}

function lacks(parse: (v: unknown) => unknown, good: Fields, fields: string[]) {
	it.each(fields)('takes a value without %s, and does not add the field', (field) => {
		const value = parse(without(good, field));
		expect(value).toEqual(without(good, field));
		expect(Object.hasOwn(value as object, field)).toBe(false);
	});
}

function notObjects(parse: (v: unknown) => unknown) {
	it.each([null, undefined, 'row', 3, true, []])('does not take %j', (v) => {
		expect(parse(v)).toBeNull();
	});
}

const ROW = {
	id: '01k0aaaaaaaaaaaaaaaaaaaaaa',
	owner: 'u-ada',
	title: 'Tides',
	body: 'low tide',
	tags: ['sea'],
	created_at: STAMP,
	updated_at: STAMP,
	updated_by: 'u-ada',
	titled: true,
	seq: 4,
	private: true,
	shared: false,
	encrypted: true,
	head: 'AQ==',
	head_seq: 4,
	ended: { through: 3, nonce: 'n', proof: 'cA==' }
};

describe('parseRow', () => {
	drops(parseRow, ROW);
	notObjects(parseRow);
	needs(parseRow, ROW, ['id', 'title', 'body', 'tags', 'created_at', 'updated_at']);
	lacks(parseRow, ROW, [
		'owner',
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
	refuses(parseRow, ROW, {
		id: [1, null],
		owner: [1, null],
		title: [1, null],
		body: [['low tide'], null],
		tags: ['sea', [1], null],
		created_at: [0, null],
		updated_at: [0, null],
		updated_by: [1, null],
		titled: ['true', 1, null],
		seq: ['1000', 1.5, UNSAFE, true],
		private: ['true', 1, null],
		shared: ['false', 0, null],
		encrypted: ['true', 1, null],
		head: [1, null],
		head_seq: ['4', 4.5, UNSAFE, null],
		ended: [
			null,
			'proof',
			{ through: '3', nonce: 'n', proof: 'cA==' },
			{ through: UNSAFE, nonce: 'n', proof: 'cA==' },
			{ through: 3, nonce: 1, proof: 'cA==' },
			{ through: 3, nonce: 'n', proof: null },
			{ nonce: 'n', proof: 'cA==' }
		]
	});

	it('takes a null seq, the seq of a note that has no doc yet', () => {
		expect(parseRow({ ...ROW, seq: null })).toEqual({ ...ROW, seq: null });
	});

	it('drops a field that it does not know inside ended', () => {
		const ended = { ...ROW.ended, by: 'device' };
		expect(parseRow({ ...ROW, ended })?.ended).toEqual(ROW.ended);
	});

	it('takes a row that only has the fields that it names as that object', () => {
		const row = { ...ROW };
		expect(parseRow(row)).toBe(row);
	});
});

describe('parseRows', () => {
	const plain = { id: 'a', title: 'A', body: '', tags: [], created_at: STAMP, updated_at: STAMP };

	it('names the id of each row that does not parse, and drops one without an id', () => {
		const answer = [plain, { ...plain, id: 'b', seq: '1000' }, { ...plain, id: 3 }, 'c'];
		expect(parseRows(answer)).toEqual({ rows: [plain], refused: ['b'] });
	});

	it('takes a list whose rows each parse to themselves as that list', () => {
		const notes = [plain, { ...plain, id: 'b' }];
		expect(parseRows(notes).rows).toBe(notes);
	});

	it('copies a row with a field that it does not name, and takes the others as they are', () => {
		const other = { ...plain, id: 'b' };
		const { rows } = parseRows([plain, { ...other, refused: 'keys' }]);
		expect(rows[0]).toBe(plain);
		expect(rows[1]).toEqual(other);
	});
});

const LISTING = { notes: [{ id: 'a' }], cursor: 7 };

describe('parseListing', () => {
	drops(parseListing, LISTING);
	notObjects(parseListing);
	needs(parseListing, LISTING, ['notes', 'cursor']);
	refuses(parseListing, LISTING, {
		notes: [{ id: 'a' }, 'a', null],
		cursor: ['7', 7.5, UNSAFE, -UNSAFE, null]
	});

	it('leaves each row to parseRows', () => {
		expect(parseListing({ notes: ['not a row'], cursor: 0 })).toEqual({
			notes: ['not a row'],
			cursor: 0
		});
	});
});

const DELTA = { notes: [{ id: 'a' }], tombstones: ['b'], cursor: 7 };

describe('parseDelta', () => {
	drops(parseDelta, DELTA);
	notObjects(parseDelta);
	needs(parseDelta, DELTA, ['notes', 'tombstones', 'cursor']);
	refuses(parseDelta, DELTA, {
		notes: [{ id: 'a' }, null],
		tombstones: ['b', [1], null],
		cursor: ['7', 7.5, UNSAFE, null]
	});
});

const ENTRY = { seq: 1, tag: 'BwcHBwcHBwc=', through: null, blob: 'AQ==' };
const PULLED = { seq: 2, entries: [{ ...ENTRY, seq: 0, through: -1 }, ENTRY] };

describe('parsePulled', () => {
	drops(parsePulled, PULLED);
	notObjects(parsePulled);
	needs(parsePulled, PULLED, ['seq', 'entries']);
	refuses(parsePulled, PULLED, {
		seq: ['1000', 2.5, UNSAFE, null],
		entries: [ENTRY, null],
		reset: [false, 'true', 1, null]
	});

	const entry = (over: Fields) => ({ seq: 2, entries: [{ ...ENTRY, ...over, unknown: 'x' }] });

	it.each([
		['seq', '1'],
		['seq', 1.5],
		['seq', UNSAFE],
		['tag', 7],
		['tag', null],
		['through', '-1'],
		['through', 0.5],
		['through', UNSAFE],
		['blob', 1],
		['blob', null]
	])('does not take an entry with %s as %j', (field, value) => {
		expect(parsePulled(entry({ [field]: value }))).toBeNull();
	});

	it.each(['seq', 'tag', 'through', 'blob'])('does not take an entry without %s', (field) => {
		expect(parsePulled({ seq: 2, entries: [without(ENTRY, field)] })).toBeNull();
	});

	it('drops a field that it does not know inside an entry', () => {
		expect(parsePulled(entry({}))).toEqual({ seq: 2, entries: [ENTRY] });
	});

	it('takes reset, and drops what is beside it', () => {
		expect(parsePulled({ reset: true, unknown: 'x' })).toEqual({ reset: true });
	});
});

const STORED = { seq: 3, tag: 'BwcHBwcHBwc=' };

describe('parseStored', () => {
	drops(parseStored, STORED);
	notObjects(parseStored);
	needs(parseStored, STORED, ['seq', 'tag']);
	refuses(parseStored, STORED, {
		seq: ['3', 3.5, UNSAFE, null],
		tag: [8, null]
	});
});

const SAID = {
	error: 'the value is not under your newest user key',
	seq: 2,
	key: '0011223344556677'
};

describe('parseSaid', () => {
	drops(parseSaid, SAID);
	notObjects(parseSaid);
	lacks(parseSaid, SAID, ['error', 'seq', 'key']);
	refuses(parseSaid, SAID, {
		error: [1, null],
		seq: ['2', 2.5, UNSAFE, null],
		key: [1, true]
	});

	it('takes a null key, the key of a person who has no key list', () => {
		expect(parseSaid({ error: 'no key list', key: null })).toEqual({
			error: 'no key list',
			key: null
		});
	});
});
