import { afterEach, describe, expect, it } from 'vitest';

import { ownersShown, withOwners } from './author';
import { notes } from './store.svelte';
import type { Hit, Note } from './types';

const ME = 'u-dev';
const MIRA = 'u-mira';
const CARA = 'u-cara';

const hit = (id: string, title: string, owner?: string): Hit => ({
	id,
	owner,
	title,
	tags: [],
	updated_at: '2026-01-01T00:00:00.000Z',
	snippet: '',
	draft: false
});

const noteOf = ({ id, owner, title, tags, updated_at }: Hit): Note => ({
	id,
	owner,
	title,
	tags,
	body: '',
	created_at: updated_at,
	updated_at
});

function corpus(rows: Hit[], over: (n: Note) => Note = (n) => n) {
	notes.me = ME;
	notes.all = rows.map((row) => over(noteOf(row)));
}

afterEach(() => {
	notes.me = null;
	notes.all = [];
});

describe('the rows of a list that show their owner', () => {
	it('are the notes someone else owns whose title another row has, in any case', () => {
		notes.me = ME;
		const rows = [
			hit('mine', 'Journal', ME),
			hit('hers', 'journal', MIRA),
			hit('tides', 'Tidepools', MIRA),
			hit('caras', 'JOURNAL', CARA),
			hit('minted', 'Tidepools')
		];
		expect([...ownersShown(rows)]).toEqual([
			['hers', MIRA],
			['tides', MIRA],
			['caras', CARA]
		]);
	});

	it('are none where every title is in one row', () => {
		notes.me = ME;
		expect(ownersShown([hit('mine', 'Journal', ME), hit('tides', 'Tidepools', MIRA)]).size).toBe(0);
	});

	it('include a stub beside a note of its title', () => {
		notes.me = ME;
		const stub = { id: 'tp', title: 'Journal', owner: MIRA, to: [] };
		expect([...ownersShown([hit('mine', 'Journal', ME), stub])]).toEqual([['tp', MIRA]]);
	});

	it('take a draft’s label for no title', () => {
		notes.me = ME;
		const mine = noteOf(hit('mine', 'Journal', ME));
		const hers = noteOf(hit('hers', 'Journal', MIRA));
		expect(ownersShown([mine, { ...hers, titled: false }]).size).toBe(0);
		expect(ownersShown([{ ...mine, titled: false }, hers]).size).toBe(0);
	});

	it('are none before the viewer is known', () => {
		expect(ownersShown([hit('mine', 'Journal', ME), hit('hers', 'Journal', MIRA)]).size).toBe(0);
	});
});

describe('withOwners', () => {
	it('only copies the rows that show their owner, and keeps each copy', () => {
		const rows = [hit('mine', 'Journal', ME), hit('hers', 'Journal', MIRA), hit('tides', 'Tides')];
		corpus(rows);
		const named = withOwners(rows);
		expect(named[0]).toBe(rows[0]);
		expect(named[1]).toEqual({ ...rows[1], by: MIRA });
		expect(named[2]).toBe(rows[2]);
		expect(withOwners([...rows].reverse())[1]).toBe(named[1]);
	});

	it('answers the list itself where no row shows its owner', () => {
		const rows = [hit('mine', 'Journal', ME), hit('tides', 'Tidepools', MIRA)];
		corpus(rows);
		expect(withOwners(rows)).toBe(rows);
	});

	it('answers the list itself where the other note of the title is in no row', () => {
		const rows = [hit('mine', 'Journal', ME), hit('hers', 'Journal', MIRA)];
		corpus(rows);
		const lone = [rows[1]!];
		expect(withOwners(lone)).toBe(lone);
	});

	it("doesn't show an owner on a row that the corpus lacks", () => {
		const rows = [hit('mine', 'Journal', ME), hit('hers', 'Journal', MIRA)];
		corpus(rows);
		const early = [...rows, hit('caras', 'Journal', CARA)];
		expect(withOwners(early).map((row) => row.by)).toEqual([undefined, MIRA, undefined]);
	});

	it("doesn't show an owner beside a draft of the same label", () => {
		const rows = [hit('mine', 'Journal', ME), hit('hers', 'Journal', MIRA)];
		corpus(rows, (n) => (n.id === 'mine' ? { ...n, titled: false } : n));
		expect(withOwners(rows)).toBe(rows);
	});

	it('follows a title that changes in the corpus', () => {
		const rows = [hit('mine', 'Diary', ME), hit('hers', 'Journal', MIRA)];
		corpus(rows);
		expect(withOwners(rows)).toBe(rows);

		const retitled = [hit('mine', 'Journal', ME), rows[1]!];
		notes.patchMeta('mine', { title: 'Journal' }, 'copy');
		expect(withOwners(retitled)[1]).toEqual({ ...rows[1], by: MIRA });
	});
});
