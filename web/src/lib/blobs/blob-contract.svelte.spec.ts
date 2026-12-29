// server/tests/blob_contract.rs runs these cases against the real routes.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { unhex } from '$lib/keys/encode';

import contract from '../../../../docs/blob.contract.json';

import { FakeBlobs } from './blob-testing';

type Bytes = Uint8Array<ArrayBuffer>;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface Step {
	do: string;
	body?: Json;
	status: number;
	answer?: Record<string, Json>;
	bytes?: Json;
	type?: string;
}

interface Case {
	name: string;
	runs?: string;
	why?: string;
	given: { key: string | null; lines?: string[] };
	steps: Step[];
}

const file = contract as unknown as { with: Record<string, string>; cases: Case[] };

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const HEADERS = {
	'cache-control': 'private, max-age=31536000, immutable',
	'x-content-type-options': 'nosniff'
};

type With = Record<string, string>;

function named(have: With, name: string): string {
	const value = have[name];
	if (value === undefined) throw new Error(`the contract names ${name}, and nothing has that name`);
	return value;
}

const placed = (have: With, template: string): string =>
	template.replace(/\{(\w+)\}/g, (_, name: string) => named(have, name));

const isObject = (v: Json | undefined): v is { [key: string]: Json } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

function form(value: Json): [string, Json] | null {
	if (!isObject(value)) return null;
	const entries = Object.entries(value);
	return entries.length === 1 && entries[0]![0].startsWith('$') ? entries[0]! : null;
}

function bytesOf(have: With, body: Json): Bytes {
	const [kind, spec] = form(body) ?? ['', null];
	if (kind === '$value') {
		const [key, len, fill, version = 0x01] = spec as [string, number, number, number?];
		const value = new Uint8Array(len).fill(fill);
		value[0] = version;
		value.set(unhex(named(have, key))!, 1);
		return value;
	}
	if (kind === '$image') {
		const [len, fill] = spec as [number, number];
		const image = new Uint8Array(len).fill(fill);
		image.set(PNG);
		return image;
	}
	throw new Error(`${JSON.stringify(body)} is not a form of a body`);
}

function differs(have: With, want: Json, got: Json | undefined, at: string): string | null {
	const wrong = (expected: string) => `${at}: expected ${expected}, got ${JSON.stringify(got)}`;
	const special = form(want);
	if (special?.[0] === '$absent') return got === undefined ? null : wrong('no such key');
	if (special?.[0] === '$any' && special[1] === 'text')
		return typeof got === 'string' ? null : wrong('a text');
	if (special && special[0] !== '$kept') throw new Error(`${at}: no form ${special[0]}`);
	const exact = special ? named(have, special[1] as string) : want;
	return JSON.stringify(got) === JSON.stringify(exact) ? null : wrong(JSON.stringify(exact));
}

let blobs: FakeBlobs;
let restore: () => void;

beforeEach(() => {
	blobs = new FakeBlobs();
	restore = blobs.install();
});

afterEach(() => restore());

async function run(c: Case): Promise<string[]> {
	const have = file.with;
	blobs.newest = c.given.key === null ? null : named(have, c.given.key);
	const lines = (c.given.lines ?? []).map((line) => placed(have, line));
	blobs.shows = (hash) => lines.some((line) => line.includes(hash));
	const wrong: string[] = [];
	for (const [i, step] of c.steps.entries()) {
		const [method, template] = step.do.split(' ') as [string, string];
		const path = placed(have, template);
		const at = `step ${i + 1} (${method} ${path})`;
		const body = step.body === undefined ? undefined : bytesOf(have, step.body);
		const res = await fetch(path, { method, body });
		if (res.status !== step.status) {
			wrong.push(`${at}: status ${res.status}, not ${step.status}`);
			continue;
		}
		if (step.bytes !== undefined) {
			const got = new Uint8Array(await res.clone().arrayBuffer());
			const want = bytesOf(have, step.bytes);
			if (got.length !== want.length || got.some((byte, j) => byte !== want[j]))
				wrong.push(`${at}: the body is not the bytes of the case`);
			const headers = { 'content-type': step.type ?? null, ...HEADERS };
			for (const [name, value] of Object.entries(headers))
				if (res.headers.get(name) !== value)
					wrong.push(`${at}: ${name} is ${res.headers.get(name)}, not ${value}`);
		}
		const said = (await res.json().catch(() => null)) as Json;
		for (const [key, inner] of Object.entries(step.answer ?? {})) {
			const got = isObject(said) ? said[key] : undefined;
			const difference = differs(have, inner, got, `answer.${key}`);
			if (difference !== null) wrong.push(`${at}: ${difference}`);
		}
	}
	return wrong;
}

describe('the fake of the image routes', () => {
	for (const c of file.cases.filter((c) => c.runs === undefined || c.runs === 'fake'))
		it(c.name, async () => {
			expect(await run(c)).toEqual([]);
		});

	it('runs each case, but for the ones that say why only the server can', () => {
		const left = file.cases.filter((c) => c.runs !== undefined && c.runs !== 'fake');
		expect(left.map((c) => [c.runs, typeof c.why])).toEqual(left.map(() => ['server', 'string']));
	});
});

describe('the matcher of the cases', () => {
	const have = { png: 'aa-4x2.png', newest: '0011223344556677' };
	const got: Record<string, Json> = { name: 'aa-4x2.png', key: null, error: 'refused' };
	const pass = (want: Json, key: string) => differs(have, want, got[key], key);

	it('passes a key that has what its case names', () => {
		expect(pass({ $kept: 'png' }, 'name')).toBeNull();
		expect(pass('aa-4x2.png', 'name')).toBeNull();
		expect(pass(null, 'key')).toBeNull();
		expect(pass({ $any: 'text' }, 'error')).toBeNull();
		expect(pass({ $absent: true }, 'seq')).toBeNull();
	});

	it('fails a key that differs', () => {
		const wants: [Json, string][] = [
			['bb-4x2.png', 'name'],
			[{ $kept: 'png' }, 'error'],
			[{ $kept: 'png' }, 'seq'],
			[null, 'seq'],
			['0011223344556677', 'key'],
			[{ $any: 'text' }, 'key'],
			[{ $absent: true }, 'key']
		];
		for (const [want, key] of wants)
			expect(pass(want, key), `${JSON.stringify(want)} at ${key}`).not.toBeNull();
	});

	it('throws for a name that nothing has', () => {
		expect(() => pass({ $kept: 'gif' }, 'name')).toThrow('nothing has that name');
	});

	it('makes the bytes that a form of a body names', () => {
		expect([...bytesOf(have, { $value: ['newest', 12, 7] })]).toEqual([
			1, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 7, 7, 7
		]);
		expect(bytesOf(have, { $value: ['newest', 10, 7, 2] })[0]).toBe(2);
		expect([...bytesOf(have, { $image: [10, 9] })]).toEqual([...PNG, 9, 9]);
	});
});
