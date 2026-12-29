// server/tests/log_contract.rs runs these cases against the real routes.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { base64, unbase64 } from '$lib/api/base64';
import {
	parseDelta,
	parseListing,
	parsePulled,
	parseRow,
	parseRows,
	parseSaid,
	parseStored
} from '$lib/api/parse';
import { unhex } from '$lib/keys/encode';

import contract from '../../../../docs/log.contract.json';
import { FakeNotes, plainRow } from './encrypted-testing';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface Step {
	do: string;
	body?: Json;
	status: number;
	answer?: Json;
	keep?: Record<string, string>;
}

interface Case {
	name: string;
	runs?: string;
	why?: string;
	given: { key?: string | null; plain?: boolean };
	steps: Step[];
}

const file = contract as unknown as { with: Record<string, string>; cases: Case[] };

const PLAIN = '01k0pppppppppppppppppppppp';

/** The values of `with`, the id of the plaintext note, and what the steps kept. */
type Kept = Record<string, Json>;

const isObject = (v: Json | undefined): v is { [key: string]: Json } =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

function form(value: Json): [string, Json] | null {
	if (!isObject(value)) return null;
	const entries = Object.entries(value);
	return entries.length === 1 && entries[0]![0].startsWith('$') ? entries[0]! : null;
}

function named(kept: Kept, name: string): Json {
	const value = kept[name];
	if (value === undefined) throw new Error(`the contract names ${name}, and nothing has that name`);
	return value;
}

function encryptedValue(kept: Kept, spec: Json): string {
	const [key, len, fill, version = 0x01] = spec as [string, number, number, number?];
	const value = new Uint8Array(len).fill(fill);
	value[0] = version;
	value.set(unhex(named(kept, key) as string)!, 1);
	return base64(value);
}

function filled(kept: Kept, value: Json): Json {
	const special = form(value);
	if (special?.[0] === '$value') return encryptedValue(kept, special[1]);
	if (special?.[0] === '$kept') return named(kept, special[1] as string);
	if (Array.isArray(value)) return value.map((v) => filled(kept, v));
	if (!isObject(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, filled(kept, v)]));
}

const pathOf = (kept: Kept, template: string): string =>
	template.replace(/\{(\w+)\}/g, (_, name: string) =>
		encodeURIComponent(String(named(kept, name)))
	);

const same = (a: Json | undefined, b: Json): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What `got` lacks of `want`, with the place of the first difference. */
function differs(kept: Kept, want: Json, got: Json | undefined, at: string): string | null {
	const wrong = (expected: string) => `${at}: expected ${expected}, got ${JSON.stringify(got)}`;
	const special = form(want);
	if (special) {
		const [kind, inner] = special;
		if (kind === '$absent') return got === undefined ? null : wrong('no such key');
		if (kind === '$any') {
			const fits =
				inner === 'tag'
					? typeof got === 'string' && unbase64(got)?.length === 8 && base64(unbase64(got)!) === got
					: inner === 'text'
						? typeof got === 'string'
						: inner === 'number' && typeof got === 'number';
			return fits ? null : wrong(`a ${String(inner)}`);
		}
		if (kind === '$has') {
			if (!Array.isArray(got)) return wrong('a list');
			const missing = (inner as Json[]).find(
				(one) => !got.some((item) => differs(kept, one, item, at) === null)
			);
			return missing === undefined ? null : wrong(`an element like ${JSON.stringify(missing)}`);
		}
		if (kind !== '$kept' && kind !== '$value') throw new Error(`${at}: no form ${kind}`);
		const exact = filled(kept, want);
		return same(got, exact) ? null : wrong(JSON.stringify(exact));
	}
	if (Array.isArray(want)) {
		if (!Array.isArray(got)) return wrong('a list');
		if (got.length !== want.length) return wrong(`${want.length} elements`);
		for (const [i, inner] of want.entries()) {
			const difference = differs(kept, inner, got[i], `${at}[${i}]`);
			if (difference !== null) return difference;
		}
		return null;
	}
	if (isObject(want)) {
		if (!isObject(got)) return wrong('an object');
		for (const [key, inner] of Object.entries(want)) {
			const difference = differs(kept, inner, got[key], `${at}.${key}`);
			if (difference !== null) return difference;
		}
		return null;
	}
	return same(got, want) ? null : wrong(JSON.stringify(want));
}

function parses(method: string, path: string, status: number, answer: Json): boolean {
	const url = new URL(path, location.origin);
	if (status === 204) return true;
	if (status >= 400) return answer === null || parseSaid(answer) !== null;
	if (url.pathname.endsWith('/encrypted'))
		return (method === 'GET' ? parsePulled(answer) : parseStored(answer)) !== null;
	if (url.pathname !== '/api/notes') return parseRow(answer) !== null;
	const listing = url.searchParams.has('since') ? parseDelta(answer) : parseListing(answer);
	return listing !== null && parseRows(listing.notes).refused.length === 0;
}

let server: FakeNotes;
let restore: () => void;

beforeEach(() => {
	server = new FakeNotes();
	restore = server.install();
});

afterEach(() => restore());

async function run(c: Case): Promise<string[]> {
	const kept: Kept = { ...file.with };
	server.log.newest = c.given.key == null ? null : (named(kept, c.given.key) as string);
	if (c.given.plain) {
		server.put(plainRow(PLAIN));
		kept.plain = PLAIN;
	}
	const wrong: string[] = [];
	for (const [i, step] of c.steps.entries()) {
		const [method, template] = step.do.split(' ') as [string, string];
		const path = pathOf(kept, template);
		const at = `step ${i + 1} (${method} ${path})`;
		const body = step.body === undefined ? undefined : JSON.stringify(filled(kept, step.body));
		const res = await fetch(path, { method, body });
		const answer = (await res.json().catch(() => null)) as Json;
		if (res.status !== step.status) {
			wrong.push(`${at}: status ${res.status}, not ${step.status}: ${JSON.stringify(answer)}`);
			continue;
		}
		const difference =
			step.answer === undefined ? null : differs(kept, step.answer, answer, 'answer');
		if (difference !== null) wrong.push(`${at}: ${difference}`);
		if (!parses(method, path, res.status, answer))
			wrong.push(`${at}: the parser of the app does not take ${JSON.stringify(answer)}`);
		for (const [name, key] of Object.entries(step.keep ?? {})) {
			const value = isObject(answer) ? answer[key] : undefined;
			if (value === undefined) wrong.push(`${at}: the answer has no ${key} to keep as ${name}`);
			else kept[name] = value;
		}
	}
	return wrong;
}

/** The base64 of a value of 8 MiB takes most of a second, and a case has several. */
const CASE_MS = 30_000;

describe('the fake of the routes of an encrypted note', () => {
	for (const c of file.cases.filter((c) => c.runs === undefined || c.runs === 'fake'))
		it(c.name, { timeout: CASE_MS }, async () => {
			expect(await run(c)).toEqual([]);
		});

	it('runs each case, but for the ones that say why only the server can', () => {
		const left = file.cases.filter((c) => c.runs !== undefined && c.runs !== 'fake');
		expect(left.map((c) => [c.runs, typeof c.why])).toEqual(left.map(() => ['server', 'string']));
	});
});

describe('the matcher of the cases', () => {
	const got: Json = { seq: 2, tag: 'AAAAAAAAAAA=', entries: [{ seq: 1 }], id: 'n1' };
	const pass = (want: Json, body: Json = got) => differs({ note: 'n1' }, want, body, 'answer');

	it('passes a body that has what its case names', () => {
		expect(pass({ seq: 2 })).toBeNull();
		expect(pass({ tag: { $any: 'tag' }, id: { $kept: 'note' } })).toBeNull();
		expect(pass({ key: { $absent: true }, entries: { $has: [{ seq: 1 }] } })).toBeNull();
	});

	it('fails a body that differs', () => {
		const wants: Json[] = [
			{ seq: 3 },
			{ seq: null },
			{ key: null },
			{ seq: { $absent: true } },
			{ id: { $any: 'tag' } },
			{ tag: { $kept: 'note' } },
			{ entries: [] },
			{ entries: [{ seq: 1 }, { seq: 2 }] },
			{ entries: [{ seq: 2 }] },
			{ entries: { $has: [{ seq: 2 }] } },
			{ tag: { $any: 'number' } },
			[]
		];
		for (const want of wants) expect(pass(want), JSON.stringify(want)).not.toBeNull();
		expect(pass({ tag: { $any: 'tag' } }, { tag: 'AAAA' })).not.toBeNull();
	});

	it('throws for a name that nothing has, and does not match an absent key with it', () => {
		expect(() => pass({ key: { $kept: 't9' } })).toThrow('nothing has that name');
	});
});
