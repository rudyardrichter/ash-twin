import { describe, expect, it } from 'vitest';

import { cleanLabel, type Recipient } from './encode';
import {
	AGE_SECONDS,
	rules,
	UNUSED_SECONDS,
	utf8Length,
	type Device,
	type Member,
	type RecordFacts,
	type Rules,
	type Seen,
	type SeriesRecord,
	type Server
} from './rules';
import { listed, passkey, recipient, USER, versionText } from './testing/vectors';

const kindOf = (id: string) => (id.startsWith('D') ? 'device' : id === 'C' ? 'code' : 'passkey');
const member = (id: string): Member => ({ id, kind: kindOf(id), label: `label of ${id}` });
const version = (n: number, ...ids: string[]): Seen => ({
	hash: `h${n}`,
	version: { version: n, recipients: ids.map(member), passkeys: [{ id: 'pk' }] }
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

const on = (d: Device, v: Seen) => ({ ...v.version, prev: d.versions.at(-1)?.hash ?? null });

const V1 = version(1, 'D1', 'D2', 'P', 'C');
const FIRST = record('1', 'D1', 1, { why: 'first' });

function device(more: Partial<Device>): Device {
	return {
		id: 'D1',
		ids: [more.id ?? 'D1'],
		first: 1,
		versions: [V1],
		root: null,
		records: [FIRST],
		made: [],
		wraps: [],
		anchors: [],
		links: [],
		stored: [],
		now: 0,
		...more
	};
}

const ways = (d: Device, r: Rules = rules) =>
	Object.fromEntries([...r.keys(r, d)].map(([key, how]) => [key, [...how].sort()]));

describe('the keys that a device has', () => {
	it('has a key that it made', () => {
		expect(ways(device({ made: ['1'] }))).toEqual({ '1': ['made'] });
		expect(ways(device({ made: ['7'] }))).toEqual({});
	});

	it('has a key that it made only under the record that it signed, under any id that it had', () => {
		expect(ways(device({ made: ['1'], records: [{ ...FIRST, signed: false }] }))).toEqual({});
		expect(ways(device({ made: ['1'], records: [record('1', 'D2', 1)] }))).toEqual({});
		expect(ways(device({ made: ['1'], records: [record('1', 'D1', 2)] }))).toEqual({});
		expect(ways(device({ id: 'D4', ids: ['D4', 'D1'], made: ['1'] }))).toEqual({ '1': ['made'] });
	});

	it('takes the first record with a key id and a check as the record of a key, and no later one', () => {
		const second = record('2', 'D1', 1, { from: '1' });
		const sameId = record('1', 'D1', 1, { check: 'another check' });
		const sameCheck = record('3', 'D1', 1, { check: second.record.check });
		const d = device({ records: [FIRST, second, sameId, sameCheck] });
		expect([...rules.records(rules, d)]).toEqual([
			['1', FIRST.record],
			['2', second.record]
		]);
		expect(rules.newest(rules, d)).toBeUndefined();
		expect(rules.newest(rules, { ...d, records: [FIRST, second] })).toBe(second.record);
	});

	it('has its root, when a wrap gave the bytes', () => {
		const asked = device({
			id: 'D3',
			first: 2,
			versions: [version(2, 'D1', 'D2', 'D3', 'P', 'C')],
			root: { key: '1', list: 2 },
			wraps: [{ key: '1', to: 'D3' }]
		});
		expect(ways(asked)).toEqual({ '1': ['root'] });
		expect(ways({ ...asked, wraps: [] })).toEqual({});
		expect(ways({ ...asked, root: null })).toEqual({});
	});

	it('refuses a root whose record has a list version after the version that came with it', () => {
		const d = device({
			id: 'D2',
			first: 2,
			versions: [version(2, 'D1', 'D2', 'P', 'C'), version(3, 'D1', 'D2', 'P', 'C')],
			records: [FIRST, { ...record('2', 'D1', 3, { from: '1' }), signed: false }],
			root: { key: '2', list: 2 },
			wraps: [{ key: '2', to: 'D2' }]
		});
		expect(ways(d)).toEqual({});
		expect(ways({ ...d, root: { key: '2', list: 3 } })).toEqual({ '2': ['root'] });
	});

	it('has a key from a good wrap, when a device of the list signed the record', () => {
		const d = device({ id: 'D2', wraps: [{ key: '1', to: 'D2' }] });
		expect(ways(d)).toEqual({ '1': ['wrap'] });
		expect(ways({ ...d, records: [{ ...FIRST, signed: false }] })).toEqual({});
		expect(ways({ ...d, records: [record('1', 'C', 1)] })).toEqual({});
		expect(ways({ ...d, records: [record('1', 'D9', 1)] })).toEqual({});
	});

	it('takes a wrap for itself, for an earlier id, and for an anchor that it has open', () => {
		const d = device({ id: 'D2', wraps: [{ key: '1', to: 'P' }] });
		expect(ways(d)).toEqual({});
		expect(ways({ ...d, anchors: ['P'] })).toEqual({ '1': ['wrap'] });
		expect(ways({ ...d, anchors: ['C'] })).toEqual({});
		expect(ways({ ...d, id: 'D2', ids: ['D2', 'D0'], wraps: [{ key: '1', to: 'D0' }] })).toEqual({
			'1': ['wrap']
		});
	});

	it('has a key from a good link from a key that it has', () => {
		const second = record('2', 'D1', 1, { from: '1' });
		const d = device({ id: 'D2', records: [FIRST, second], wraps: [{ key: '2', to: 'D2' }] });
		expect(ways(d)).toEqual({ '2': ['wrap'] });
		expect(ways({ ...d, links: [['2', '1']] })).toEqual({ '1': ['link'], '2': ['wrap'] });
		expect(ways({ ...d, wraps: [], links: [['2', '1']] })).toEqual({});
		expect(ways({ ...d, ids: ['D2', 'D1'], made: ['1'], links: [['2', '1']] })).toEqual({
			'1': ['link', 'made'],
			'2': ['wrap']
		});
	});

	it('follows no link to a key with a later list version', () => {
		const versions = [V1, version(2, 'D1', 'D2', 'D3', 'P', 'C')];
		const later = record('2', 'D1', 2, { from: '1' });
		const stale = record('3', 'D2', 1, { from: '1' });
		const d = device({
			id: 'D3',
			first: 1,
			versions,
			records: [FIRST, later, stale],
			wraps: [{ key: '3', to: 'D3' }],
			links: [
				['3', '2'],
				['3', '1']
			]
		});
		expect(ways(d)).toEqual({ '1': ['link'], '3': ['wrap'] });
	});
});

describe('a device of the list signed a record', () => {
	const d = device({ id: 'D2', first: 2, versions: [version(2, 'D1', 'D2', 'P', 'C')] });
	const signed = (r: SeriesRecord, records = [r]) =>
		rules.signedByDevice(rules, { ...d, records }, r.record);

	it('when its list version is one that this device verified, with that hash', () => {
		expect(signed(record('2', 'D1', 2))).toBe(true);
		expect(signed(record('2', 'D1', 1))).toBe(false);
		expect(signed(record('2', 'D1', 3))).toBe(false);
		expect(signed(record('2', 'D1', 2, { list_hash: 'another' }))).toBe(false);
	});

	it('when the signature verifies and the signer is a device in that version', () => {
		expect(signed({ ...record('2', 'D1', 2), signed: false })).toBe(false);
		expect(signed(record('2', 'P', 2))).toBe(false);
		expect(signed(record('2', 'D3', 2))).toBe(false);
	});

	it('when no earlier record has its key id or its check', () => {
		const second = record('2', 'D1', 2);
		const sameId = record('2', 'D1', 2, { check: 'another check' });
		const sameCheck = record('3', 'D1', 2, { check: second.record.check });
		expect(signed(sameId, [second, sameId])).toBe(false);
		expect(signed(sameCheck, [second, sameCheck])).toBe(false);
		expect(signed(second, [second, sameId])).toBe(true);
	});
});

describe('whether a device encrypts', () => {
	const second = record('2', 'D2', 1, { from: '1' });

	it('encrypts with the newest key that it made, that is its root, or that a signed wrap gave', () => {
		expect(rules.encrypts(rules, device({ made: ['1'] }))).toBe('1');
		const wrapped = device({
			records: [FIRST, second],
			made: ['1'],
			wraps: [{ key: '2', to: 'D1' }]
		});
		expect(rules.encrypts(rules, wrapped)).toBe('2');
		const asked = device({
			id: 'D3',
			first: 2,
			versions: [version(2, 'D1', 'D2', 'D3', 'P', 'C')],
			root: { key: '1', list: 2 },
			wraps: [{ key: '1', to: 'D3' }]
		});
		expect(rules.encrypts(rules, asked)).toBe('1');
	});

	it('does not encrypt with an older key, or with no key', () => {
		expect(rules.encrypts(rules, device({ records: [FIRST, second], made: ['1'] }))).toBeNull();
		expect(rules.encrypts(rules, device({}))).toBeNull();
		expect(rules.encrypts(rules, device({ records: [], made: [] }))).toBeNull();
	});

	it('decrypts with a key from a link alone, and does not encrypt with it', () => {
		const d = device({ made: ['1'], records: [FIRST, second], links: [['1', '2']] });
		expect(ways(d)).toEqual({ '1': ['made'], '2': ['link'] });
		expect(rules.encrypts(rules, d)).toBeNull();
		expect(rules.encrypts(rules, { ...d, wraps: [{ key: '2', to: 'D1' }] })).toBe('2');
	});

	it('only encrypts with a key that is current', () => {
		const removed = version(2, 'D1', 'P', 'C');
		const d = device({ made: ['1'], versions: [V1, removed] });
		expect(rules.current(rules, d, FIRST.record)).toBe(false);
		expect(rules.encrypts(rules, d)).toBeNull();
		const next = record('2', 'D1', 2, { from: '1', why: 'removal' });
		expect(rules.encrypts(rules, { ...d, records: [FIRST, next], made: ['1', '2'] })).toBe('2');
		const added = version(2, 'D1', 'D2', 'D3', 'P', 'C');
		expect(rules.encrypts(rules, device({ made: ['1'], versions: [V1, added] }))).toBe('1');
	});

	it('does not encrypt when the newest record has the key id or the check of an earlier one', () => {
		const next = record('2', 'D1', 1, { from: '1' });
		const d = device({ made: ['1', '2', '3'], records: [FIRST, next] });
		expect(rules.encrypts(rules, d)).toBe('2');
		const sameId = record('2', 'D1', 1, { from: '1', check: 'another check' });
		const sameCheck = record('3', 'D1', 1, { from: '2', check: next.record.check });
		expect(rules.encrypts(rules, { ...d, records: [FIRST, next, sameId] })).toBeNull();
		expect(rules.encrypts(rules, { ...d, records: [FIRST, next, sameCheck] })).toBeNull();
	});

	it('does not encrypt with a key that it made when the series has a record for it that it did not sign', () => {
		const versions = [V1, version(2, 'D1', 'P', 'C')];
		const shown = { ...record('1', 'D1', 2, { why: 'first' }), signed: false };
		const d = device({ made: ['1'], versions, records: [shown] });
		expect(rules.current(rules, d, shown.record)).toBe(true);
		expect(rules.encrypts(rules, d)).toBeNull();
	});

	it('counts a version that removed a passkey, and not what its first version removed', () => {
		const withPasskey = version(2, 'D1', 'D2', 'P', 'C');
		const noPasskey: Seen = { ...withPasskey, version: { ...withPasskey.version, passkeys: [] } };
		expect(rules.current(rules, device({ versions: [V1, noPasskey] }), FIRST.record)).toBe(false);
		const from2 = device({ first: 2, versions: [version(2, 'D1', 'P', 'C')] });
		expect(rules.current(rules, from2, FIRST.record)).toBe(true);
	});

	it('does not encrypt when its id is not a device of the list', () => {
		const made = record('1', 'D1', 2, { why: 'first' });
		const d = device({
			made: ['1'],
			first: 2,
			versions: [version(2, 'D1', 'P', 'C')],
			records: [made]
		});
		expect(rules.encrypts(rules, d)).toBe('1');
		const gone = { ...d, versions: [...d.versions, version(3, 'D2', 'P', 'C')] };
		expect(rules.setUp(rules, gone)).toBe(false);
		expect(rules.encrypts(rules, { ...gone, records: [record('1', 'D1', 3)] })).toBeNull();
		expect(ways(gone)).toEqual({ '1': ['made'] });
	});

	it('uses a replaced rule wherever another rule uses it', () => {
		const d = device({ made: ['1'], versions: [V1, version(2, 'D1', 'P', 'C')] });
		const weaker: Rules = { ...rules, current: () => true };
		expect(rules.encrypts(rules, d)).toBeNull();
		expect(weaker.encrypts(weaker, d)).toBe('1');
		expect(rules.next(rules, d)).toEqual({ make: 'cannot', from: '1' });
		expect(weaker.next(weaker, d)).toBeNull();
	});
});

describe('the next key', () => {
	const versions = [version(1, 'D1', 'D2', 'D3', 'P', 'C')];
	const second = record('2', 'D1', 1, { from: '1' });
	const skipping = record('3', 'D2', 1, { from: '1', why: 'cannot' });
	const skipped = device({ versions, records: [FIRST, second, skipping], made: ['1', '2'] });

	it('is made for `age` when the newest key is 30 days old by the time of the server', () => {
		const d = device({ made: ['1'], records: [record('1', 'D1', 1, { why: 'first', time: 500 })] });
		expect(rules.next(rules, { ...d, now: 500 + AGE_SECONDS })).toEqual({ make: 'age', from: '1' });
		expect(rules.next(rules, { ...d, now: 499 + AGE_SECONDS })).toBeNull();
	});

	it('is made for `cannot` from L when the device cannot encrypt', () => {
		const unopened = device({
			id: 'D2',
			versions,
			records: [FIRST, second],
			wraps: [{ key: '1', to: 'D2' }]
		});
		expect(rules.from(rules, unopened)).toBe('1');
		expect(rules.next(rules, unopened)).toEqual({ make: 'cannot', from: '1' });
		const linkOnly = device({
			id: 'D3',
			versions,
			records: [FIRST, record('2', 'C', 1, { from: '1' })],
			wraps: [
				{ key: '1', to: 'D3' },
				{ key: '2', to: 'D3' }
			]
		});
		expect(rules.from(rules, linkOnly)).toBe('1');
		expect(rules.next(rules, linkOnly)).toEqual({ make: 'cannot', from: '1' });
	});

	it('is made from the newest key when the device has it and cannot encrypt with it', () => {
		const stale = device({ made: ['1'], versions: [V1, version(2, 'D1', 'P', 'C')] });
		expect(rules.from(rules, stale)).toBe('1');
		expect(rules.next(rules, stale)).toEqual({ make: 'cannot', from: '1' });
	});

	it('is made from the latest key that the device has, when the newest record repeats an older key id', () => {
		const again = { ...record('1', 'D2', 1, { from: '2', time: 0 }), signed: false };
		const d = device({ versions, records: [FIRST, second, again], made: ['1', '2'] });
		expect(rules.from(rules, d)).toBe('2');
		expect(rules.next(rules, d)).toEqual({ make: 'cannot', from: '2' });
		const without = version(2, 'D1', 'D3', 'P', 'C');
		expect(rules.comesWith(rules, d, on(d, without))?.record).toEqual({
			why: 'removal',
			from: '2'
		});
	});

	it('is not made for `age` by the time of a record that repeats the key id of the newest key', () => {
		const first = record('1', 'D1', 1, { why: 'first', time: AGE_SECONDS });
		const again = { ...record('1', 'D2', 1, { time: 0 }), signed: false };
		const d = device({ made: ['1'], records: [first, again], now: AGE_SECONDS });
		expect(rules.next(rules, { ...d, records: [first] })).toBeNull();
		expect(rules.next(rules, d)).toEqual({ make: 'cannot', from: '1' });
	});

	it('is made for `removal` from L with the version that removes', () => {
		const without = version(2, 'D1', 'D3', 'P', 'C');
		expect(rules.comesWith(rules, skipped, on(skipped, without))).toEqual({
			wraps: [],
			record: { why: 'removal', from: '2' }
		});
	});

	it('is not made by a device that a record bars: it waits, and the box names the signer', () => {
		expect(rules.bars(rules, skipped, skipping.record)).toBe(true);
		expect(rules.waits(rules, skipped, '2')).toBe(skipping.record);
		expect(rules.next(rules, skipped)).toEqual({ wait: 'D2', label: 'label of D2' });
	});

	it('is made for `removal` by a device that a record bars', () => {
		const withoutSigner = version(2, 'D1', 'D3', 'P', 'C');
		expect(rules.next(rules, skipped)).toHaveProperty('wait');
		expect(rules.comesWith(rules, skipped, on(skipped, withoutSigner))?.record).toEqual({
			why: 'removal',
			from: '2'
		});
	});

	it('is not barred by the record of a device that was removed', () => {
		const after = { ...skipped, versions: [...versions, version(2, 'D1', 'D3', 'P', 'C')] };
		expect(rules.bars(rules, after, skipping.record)).toBe(false);
		expect(rules.next(rules, after)).toEqual({ make: 'cannot', from: '2' });
	});

	it('counts a record that an earlier id of the device signed as its own', () => {
		const again = { ...skipped, id: 'D4', ids: ['D4', 'D1'], made: ['1', '2'] };
		const now = { ...again, versions: [version(1, 'D2', 'D3', 'D4', 'P', 'C')] };
		expect(rules.bars(rules, now, skipping.record)).toBe(true);
		const own = record('3', 'D1', 1, { from: '1', why: 'cannot' });
		expect(rules.bars(rules, { ...now, records: [FIRST, second, own] }, own.record)).toBe(false);
		const stranger = { ...now, ids: ['D4'] };
		expect(rules.bars(rules, stranger, skipping.record)).toBe(false);
	});

	it('is barred by a `cannot` record that skipped a `cannot` record', () => {
		const first = record('2', 'D2', 1, { from: '1', why: 'cannot' });
		const again = record('3', 'D3', 1, { from: '1', why: 'cannot' });
		const d = device({ versions, records: [FIRST, first, again], made: ['1'] });
		expect(rules.bars(rules, d, first.record)).toBe(false);
		expect(rules.bars(rules, d, again.record)).toBe(true);
		expect(rules.next(rules, d)).toEqual({ wait: 'D3', label: 'label of D3' });
	});

	it('is not barred by a record whose signature fails, or that no device signed', () => {
		const unsigned = { ...skipping, signed: false };
		const d = { ...skipped, records: [FIRST, second, unsigned] };
		expect(rules.bars(rules, d, unsigned.record)).toBe(false);
		expect(rules.next(rules, d)).toEqual({ make: 'cannot', from: '2' });
		const byPasskey = record('3', 'P', 1, { from: '1', why: 'cannot' });
		const records = [FIRST, second, byPasskey];
		expect(rules.bars(rules, { ...skipped, records }, byPasskey.record)).toBe(false);
	});

	it('is not barred for a skipped record that has its id and a signature that fails', () => {
		const forged = { ...second, signed: false };
		const d = { ...skipped, records: [FIRST, forged, skipping], made: ['1'] };
		expect(rules.bars(rules, d, skipping.record)).toBe(false);
	});

	it('is not barred by a record that is not `cannot`, or that skipped nothing of this device', () => {
		const age = record('3', 'D2', 1, { from: '1', why: 'age' });
		expect(rules.bars(rules, { ...skipped, records: [FIRST, second, age] }, age.record)).toBe(
			false
		);
		const onward = record('3', 'D2', 1, { from: '2', why: 'cannot' });
		expect(
			rules.skips(rules, { ...skipped, records: [FIRST, second, onward] }, onward.record)
		).toEqual([]);
		expect(rules.bars(rules, { ...skipped, records: [FIRST, second, onward] }, onward.record)).toBe(
			false
		);
	});

	it('stops waiting when the device has the key of the record that bars it', () => {
		const opened = { ...skipped, wraps: [{ key: '3', to: 'D1' }] };
		expect(rules.encrypts(rules, opened)).toBe('3');
		expect(rules.next(rules, opened)).toBeNull();
	});
});

describe('what a device adds', () => {
	const versions = [V1, version(2, 'D1', 'D2', 'D3', 'P', 'C')];
	const second = record('2', 'D2', 2, { from: '1' });
	const d = device({
		versions,
		records: [FIRST, second],
		made: ['1'],
		wraps: [{ key: '2', to: 'D1' }]
	});

	it('adds a wrap of the newest key for each recipient of the newest version that has none', () => {
		expect(rules.wrapsToAdd(rules, { ...d, stored: ['D1', 'D2', 'C'] })).toEqual([
			{ key: '2', to: 'D3' },
			{ key: '2', to: 'P' }
		]);
		expect(rules.wrapsToAdd(rules, { ...d, stored: ['D1', 'D2', 'D3', 'P', 'C'] })).toEqual([]);
	});

	it('only makes a wrap for a recipient of the newest version, or of the version that it signs', () => {
		const removed = [...versions, version(3, 'D1', 'D3', 'P', 'C')];
		const third = record('3', 'D1', 3, { from: '2', why: 'removal' });
		const after = { ...d, versions: removed, records: [FIRST, second, third], made: ['1', '3'] };
		expect(rules.wrapsToAdd(rules, after).map((w) => w.to)).toEqual(['D1', 'D3', 'P', 'C']);
		const signs = version(4, 'D1', 'D3', 'D4', 'P', 'C');
		expect(rules.comesWith(rules, after, on(after, signs))).toEqual({
			wraps: [{ key: '3', to: 'D4' }],
			record: null
		});
	});

	it('signs no version on a base other than its newest: against the newest, a removed recipient counts as added', () => {
		const removed = [...versions, version(3, 'D1', 'D3', 'P', 'C')];
		const third = record('3', 'D1', 3, { from: '2', why: 'removal' });
		const after = { ...d, versions: removed, records: [FIRST, second, third], made: ['1', '3'] };
		const onTheOlder = { ...version(3, 'D1', 'D2', 'D3', 'D4', 'P', 'C').version, prev: 'h2' };
		expect(rules.comesWith(rules, after, onTheOlder)).toBeNull();
		expect(rules.comesWith(rules, d, onTheOlder)).toEqual({
			wraps: [{ key: '2', to: 'D4' }],
			record: null
		});
	});

	it('only adds a recipient with the key that it encrypts with, and not with a newest key that is not current', () => {
		const stale = { ...d, versions: [...versions, version(3, 'D1', 'D3', 'P', 'C')] };
		expect(ways(stale)['2']).toEqual(['wrap']);
		expect(rules.encrypts(rules, stale)).toBeNull();
		const adds = version(4, 'D1', 'D3', 'D4', 'P', 'C');
		expect(rules.comesWith(rules, stale, on(stale, adds))).toBeNull();
	});

	it('signs no version that adds a recipient when the newest record repeats an older key id', () => {
		const again = { ...record('1', 'D2', 2, { from: '2' }), signed: false };
		const lied = { ...d, records: [FIRST, second, again] };
		const adds = version(3, 'D1', 'D2', 'D3', 'D4', 'P', 'C');
		expect(rules.comesWith(rules, d, on(d, adds))).toEqual({
			wraps: [{ key: '2', to: 'D4' }],
			record: null
		});
		expect(rules.comesWith(rules, lied, on(lied, adds))).toBeNull();
		expect(rules.wrapsToAdd(rules, lied)).toEqual([]);
		expect(rules.unreached(rules, lied)).toEqual([]);
	});

	it('adds nothing when it does not encrypt', () => {
		const cannot = { ...d, wraps: [] };
		expect(rules.wrapsToAdd(rules, cannot)).toEqual([]);
		expect(rules.linksToAdd(rules, cannot)).toEqual([]);
		expect(rules.canSend(rules, cannot)).toBe(false);
	});

	it('sends an entry after its wrap for each recipient is stored', () => {
		expect(rules.canSend(rules, d)).toBe(false);
		expect(rules.canSend(rules, { ...d, stored: ['D1', 'D2', 'D3', 'P'] })).toBe(false);
		expect(rules.canSend(rules, { ...d, stored: ['D1', 'D2', 'D3', 'P', 'C'] })).toBe(true);
	});

	it("doesn't send an entry under a key that it made while a later recipient has no wrap of it", () => {
		const maker = device({ made: ['1'], stored: ['D1', 'D2', 'P', 'C'] });
		expect(rules.canSend(rules, maker)).toBe(true);
		const grown = { ...maker, versions: [V1, version(2, 'D1', 'D2', 'P', 'P2', 'C')] };
		expect(rules.encrypts(rules, grown)).toBe('1');
		expect(rules.canSend(rules, grown)).toBe(false);
		expect(rules.wrapsToAdd(rules, grown)).toEqual([{ key: '1', to: 'P2' }]);
		expect(rules.canSend(rules, { ...grown, stored: [...maker.stored, 'P2'] })).toBe(true);
	});

	it('adds a link from the newest key to each key that it has and that the links do not reach', () => {
		expect(rules.linksToAdd(rules, d)).toEqual([['2', '1']]);
		expect(rules.linksToAdd(rules, { ...d, links: [['2', '1']] })).toEqual([]);
		const third = record('3', 'D2', 2, { from: '1' });
		const skipped = {
			...d,
			records: [FIRST, second, third],
			wraps: [
				{ key: '2', to: 'D1' },
				{ key: '3', to: 'D1' }
			],
			links: [['3', '1']] as const
		};
		expect(rules.linksToAdd(rules, skipped)).toEqual([['3', '2']]);
	});

	it("doesn't make a link to a key with a later list version", () => {
		const stale = record('3', 'D2', 1, { from: '1' });
		const lower = {
			...d,
			records: [FIRST, second, stale],
			wraps: [
				{ key: '2', to: 'D1' },
				{ key: '3', to: 'D1' }
			],
			links: [['3', '1']] as const
		};
		expect(rules.encrypts(rules, lower)).toBe('3');
		expect(Object.keys(ways(lower)).sort()).toEqual(['1', '2', '3']);
		expect(rules.linksToAdd(rules, lower)).toEqual([]);
	});

	it('answers an ask with its links first, and with wraps of the newest key and of no other', () => {
		expect(rules.answer(rules, d, ['D4', 'P4'])).toEqual({
			links: [['2', '1']],
			wraps: [
				{ key: '2', to: 'D4' },
				{ key: '2', to: 'P4' }
			]
		});
		expect(rules.answer(rules, { ...d, links: [['2', '1']] }, ['D4'])?.links).toEqual([]);
		expect(rules.answer(rules, { ...d, wraps: [] }, ['D4'])).toBeNull();
	});

	it('cannot sign a version that adds a recipient when it does not have the newest key', () => {
		const adds = version(3, 'D1', 'D2', 'D3', 'D4', 'P', 'C');
		expect(rules.comesWith(rules, { ...d, wraps: [] }, on(d, adds))).toBeNull();
		expect(rules.comesWith(rules, d, on(d, adds))).toEqual({
			wraps: [{ key: '2', to: 'D4' }],
			record: null
		});
	});
});

describe('a setup', () => {
	const kept = device({
		id: 'D5',
		ids: ['D5', 'D2'],
		first: 2,
		versions: [version(2, 'D1', 'D2', 'P', 'C'), version(3, 'D1', 'P', 'C')]
	});

	it('is one of three cases for a device that has a list', () => {
		expect(rules.setupCase(rules, kept, { list: 2, list_hash: 'h2' })).toBe('root');
		expect(rules.setupCase(rules, kept, { list: 3, list_hash: 'h3' })).toBe('root');
		expect(rules.setupCase(rules, kept, { list: 1, list_hash: 'h1' })).toBe('no root');
		expect(rules.setupCase(rules, kept, { list: 3, list_hash: 'another' })).toBe('refuse');
		expect(rules.setupCase(rules, kept, { list: 4, list_hash: 'h4' })).toBe('refuse');
		expect(rules.setupCase(rules, device({ versions: [] }), { list: 9, list_hash: 'h9' })).toBe(
			'root'
		);
	});

	it('wraps L for the new device, and each key that the links from L do not reach', () => {
		const second = record('2', 'D1', 1, { from: '1' });
		const third = record('3', 'D2', 1, { from: '1' });
		const d = device({
			id: 'D9',
			versions: [V1],
			records: [FIRST, second, third],
			anchors: ['C'],
			root: { key: '1', list: 1 },
			wraps: [
				{ key: '1', to: 'C' },
				{ key: '2', to: 'C' },
				{ key: '3', to: 'C' }
			],
			links: [['3', '1']]
		});
		expect(rules.from(rules, d)).toBe('3');
		expect(rules.setupWraps(rules, d)).toEqual(['3', '2']);
		expect(rules.setupWraps(rules, { ...d, wraps: [], root: null })).toEqual([]);
	});
});

describe('the rules of the server for a list', () => {
	const D1 = recipient('device 1', 'device');
	const D2 = recipient('device 2', 'device');
	const D3 = recipient('device 3', 'device');
	const C = recipient('code 1', 'code');
	const PK = passkey('passkey 1');
	const make = (n: number, recipients: Recipient[]) =>
		listed(
			versionText({
				user: USER,
				version: n,
				prev: null,
				nonce: 'n',
				by: D1.id,
				passkeys: [PK],
				recipients
			})
		)!;

	it('knows a version that removes, and each id that is gone', () => {
		const versions = [make(1, [D1, C]), make(2, [D1, D2, C]), make(3, [D1, C])];
		const [v1, v2, v3] = [versions[0]!.version, versions[1]!.version, versions[2]!.version];
		expect(rules.gone(rules, versions)).toEqual([D2.id]);
		expect(rules.removes(rules, v1, v2)).toBe(false);
		expect(rules.removes(rules, v2, v3)).toBe(true);
		expect(rules.added(rules, v1, v2)).toEqual([D2]);
		expect(rules.needsApproval(rules, v2, v3)).toBe(false);
		expect(rules.needsApproval(rules, v1, v2)).toBe(true);
		expect(rules.approves(rules, v1, v2, PK.id)).toBe(true);
		expect(rules.approves(rules, v1, v2, C.id)).toBe(true);
		expect(rules.approves(rules, v1, v2, D1.id)).toBe(false);
	});

	it('takes the label that cleanLabel gives, and not one of 70 bytes', () => {
		const long = 'a' + 'é'.repeat(34) + 'b';
		expect(utf8Length(long)).toBe(70);
		const broken = (label: string) =>
			rules.broken(rules, {
				user: USER,
				before: null,
				gone: [],
				next: make(1, [recipient('device 1', 'device', { label }), C]),
				signed: true,
				approval: { by: PK.id, verified: true }
			});
		expect(broken(long)).toEqual(['label']);
		expect(broken(cleanLabel(long))).toEqual([]);
		expect(broken(cleanLabel('Chrome "on"\\ Android'))).toEqual([]);
	});

	it('names a version that is not the next first', () => {
		const candidate = {
			user: 'another',
			before: make(1, [D1, C]),
			gone: [],
			next: make(3, [D1, C]),
			signed: true,
			approval: null
		};
		expect(rules.broken(rules, candidate)).toEqual(['number', 'user', 'prev']);
		expect(rules.valid(rules, candidate)).toBe('number');
	});

	it('takes a nonce for five minutes after its time', () => {
		expect(rules.fresh(rules, 1000, 1000)).toBe(true);
		expect(rules.fresh(rules, 1000, 700)).toBe(true);
		expect(rules.fresh(rules, 1000, 699)).toBe(false);
		expect(rules.fresh(rules, 1000, 1001)).toBe(false);
		expect(rules.fresh(rules, 1000, null)).toBe(false);
	});

	const day = 24 * 60 * 60;
	const server = (seen: Server['seen'], now: number, since: Server['since'] = {}): Server => ({
		user: USER,
		now,
		versions: [make(1, [D1, D2, D3, C])],
		records: [],
		wraps: [],
		links: [],
		anchors: [],
		passkeys: [],
		seen,
		since
	});

	it('finds the devices that the server has not seen for 90 days, and never the one used last', () => {
		const seen = { [D1.id]: 0, [D2.id]: 10 * day, [D3.id]: 100 * day };
		const never = { [D1.id]: 0, [D2.id]: 0, [D3.id]: 0 };
		expect(rules.unused(rules, server(seen, 100 * day))).toEqual([D1.id, D2.id]);
		expect(rules.unused(rules, server(seen, 99 * day))).toEqual([D1.id]);
		expect(rules.unused(rules, server(seen, UNUSED_SECONDS - 1))).toEqual([]);
		expect(rules.unused(rules, server(never, 400 * day))).toEqual([]);
		expect(rules.unused(rules, server(seen, 500 * day))).toEqual([D1.id, D2.id]);
	});

	it('takes a device that was never seen as no use since, and counts its 90 days from when it was added', () => {
		const since = { [D1.id]: 0, [D2.id]: day, [D3.id]: day };
		const unused = (seen: Server['seen'], now: number) =>
			rules.unused(rules, server(seen, now, since));
		expect(unused({ [D1.id]: 0 }, 400 * day)).toEqual([]);
		expect(unused({ [D1.id]: 2 * day }, 91 * day - 1)).toEqual([]);
		expect(unused({ [D1.id]: 2 * day }, 91 * day)).toEqual([D2.id, D3.id]);
		expect(unused({ [D1.id]: 0, [D2.id]: 2 * day }, 91 * day)).toEqual([D1.id, D3.id]);
	});
});
