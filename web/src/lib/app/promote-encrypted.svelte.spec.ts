import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { unlist } from '$lib/notes/listed';
import { forgetMinted, mintedIds } from '$lib/notes/minted';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import type { NewNote, Note } from '$lib/notes/types';
import { storedSaves, storeSave } from '$lib/notes/unsynced';

import { notice } from './notice.svelte';
import { app, type NotePaneState } from './state.svelte';

const SECRET: Note = {
	id: 'n1',
	title: 'private fixture',
	body: ['intro para', '', '- secret plan'].join('\n'),
	tags: [],
	private: true,
	encrypted: true,
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
};

// A body save waits for the doc's state until its test ends, so it reaches no later test.
const waiting: ((err: Error) => void)[] = [];

describe('promote on an encrypted note', () => {
	const create = notes.create;
	const update = notes.update;
	let minted: NewNote[];
	let mintedBefore: string[] = [];

	beforeEach(() => {
		vi.spyOn(notes, 'state').mockImplementation(
			() => new Promise((_, reject) => waiting.push(reject))
		);
		minted = [];
		mintedBefore = mintedIds();
		notes.all = [SECRET];
		notes.update = async (_id, patch) => ({ ...SECRET, ...patch });
		notes.create = async (input) => {
			minted.push(input);
			const made: Note = {
				id: `made${minted.length}`,
				title: input.title,
				body: '',
				tags: [],
				created_at: '2026-02-01T00:00:00Z',
				updated_at: '2026-02-01T00:00:00Z'
			};
			notes.all = [made, ...notes.all];
			return made;
		};
		app.mode = 'reader';
		app.overlay = null;
		app.surface = null;
		app.grammar.clear();
		app.lastChange = null;
		app.panes = [{ type: 'note', id: 'n1', cur: 1, closed: [] }];
		app.focus = 0;
	});

	afterEach(async () => {
		const made = mintedIds().filter((id) => !mintedBefore.includes(id));
		forgetMinted(made);
		for (const id of made) unlist(id);
		notes.create = create;
		notes.update = update;
		for (const key of Object.keys(storedSaves())) storeSave(key, null);
		for (const reject of waiting.splice(0)) reject(new Error('the test is over'));
		await saves.drain();
		notice.flash('');
		notice.text = null;
		vi.restoreAllMocks();
	});

	it('does not send the line to the server as the title of a new note', async () => {
		const pane = app.panes[0] as NotePaneState;
		expect(notes.form('n1')).toBe('encrypted');
		expect(notes.byId('n1')!.body.split('\n')[2]).toBe('- secret plan');
		expect(app.targetsOf(pane)[pane.cur]?.line).toBe(2);

		app.promoteAtCursor();
		await new Promise((done) => setTimeout(done, 0));

		expect(minted.map((m) => m.title)).not.toContain('secret plan');
	});

	it('makes an encrypted note of the line on the device', async () => {
		app.promoteAtCursor();
		await vi.waitFor(() => expect(notes.byTitle('secret plan')).toBeDefined());
		const made = notes.byTitle('secret plan')!;

		expect(made).toMatchObject({ private: true, encrypted: true });
		expect(minted).toEqual([]);
		expect(notes.byId('n1')!.body.split('\n')[2]).toBe('- [[secret plan]]');
		expect(app.lastChange).toEqual({ kind: 'promote' });
		expect(notice.text).toBeNull();
	});

	it('makes a private note from a line of a private note that is not encrypted', async () => {
		notes.all = [{ ...SECRET, id: 'p1', encrypted: false }];
		app.panes = [{ type: 'note', id: 'p1', cur: 1, closed: [] }];
		expect(notes.form('p1')).toBe('plain');

		app.promoteAtCursor();
		await vi.waitFor(() => expect(minted).toHaveLength(1));

		expect(minted).toEqual([{ title: 'secret plan', private: true }]);
	});
});
