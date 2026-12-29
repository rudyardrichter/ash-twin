import { describe, expect, test } from 'vitest';

import { rules, type Device, type RecordFacts, type Seen, type SeriesRecord } from './rules';

const kindOf = (id: string) => (id.startsWith('D') ? 'device' : id === 'C' ? 'code' : 'passkey');
const version = (n: number, ...ids: string[]): Seen => ({
	hash: `h${n}`,
	version: {
		version: n,
		recipients: ids.map((id) => ({ id, kind: kindOf(id), label: `label of ${id}` })),
		passkeys: [{ id: 'pk' }]
	}
});

function record(key: string, by: string, list: number, more: Partial<RecordFacts> = {}) {
	const made: SeriesRecord = {
		signed: true,
		record: {
			key_id: key,
			check: `check ${key}`,
			from: null,
			list,
			list_hash: `h${list}`,
			time: 0,
			why: 'age',
			by,
			...more
		}
	};
	return made;
}

const FIRST = record('1', 'D1', 1, { why: 'first' });
const REMOVAL = record('2', 'D1', 2, { from: '1', why: 'removal' });

function removed(more: Partial<Device>): Device {
	return {
		id: 'D1',
		ids: ['D1'],
		first: 1,
		versions: [version(1, 'D1', 'D2', 'P', 'C'), version(2, 'D1', 'P', 'C')],
		root: null,
		records: [FIRST, REMOVAL],
		made: ['1', '2'],
		wraps: [],
		anchors: [],
		links: [['2', '1']],
		stored: [],
		now: 0,
		...more
	};
}

describe('the rules', () => {
	test('a device does not encrypt with a key from before a removal when a later record repeats its key id', () => {
		const honest = removed({});
		expect(rules.encrypts(rules, honest)).toBe('2');
		const repeated: SeriesRecord = {
			signed: false,
			record: { ...FIRST.record, from: '2', list: 2, list_hash: 'h2', why: 'age', by: 'D2' }
		};
		const lied = removed({ records: [FIRST, REMOVAL, repeated] });
		expect(rules.keys(rules, lied).get('1')?.has('made')).toBe(true);
		expect(rules.encrypts(rules, lied)).toBeNull();
	});

	test("a device doesn't add a link from a key from before a removal to the key of that removal", () => {
		expect(rules.linksToAdd(rules, removed({}))).toEqual([]);
		const repeated: SeriesRecord = {
			signed: false,
			record: { ...FIRST.record, from: '2', list: 2, list_hash: 'h2', why: 'age', by: 'D2' }
		};
		const lied = removed({ records: [FIRST, REMOVAL, repeated] });
		expect(rules.linksToAdd(rules, lied)).toEqual([]);
	});

	test('a device does not encrypt with its root from before a removal when a later record repeats its key id', () => {
		const rooted: Device = {
			id: 'D3',
			ids: ['D3'],
			first: 2,
			versions: [version(2, 'D1', 'D2', 'D3', 'P', 'C'), version(3, 'D1', 'D3', 'P', 'C')],
			root: { key: '1', list: 2 },
			records: [FIRST],
			made: [],
			wraps: [{ key: '1', to: 'D3' }],
			anchors: [],
			links: [],
			stored: [],
			now: 0
		};
		expect([...(rules.keys(rules, rooted).get('1') ?? [])]).toEqual(['root']);
		expect(rules.encrypts(rules, rooted)).toBeNull();
		const repeated: SeriesRecord = {
			signed: false,
			record: { ...FIRST.record, list: 3, list_hash: 'h3', why: 'age', by: 'D2' }
		};
		expect(rules.encrypts(rules, { ...rooted, records: [FIRST, repeated] })).toBeNull();
	});
});
