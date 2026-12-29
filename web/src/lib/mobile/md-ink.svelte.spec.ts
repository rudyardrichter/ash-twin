import '$lib/styles/author.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Neighbors, Note, NotesSource } from '$lib/notes/types';

import Md from './Md.svelte';

const ME = 'u-dev';
const MIRA = 'u-mira';

const asked = vi.hoisted(() => [] as string[]);

function note(id: string, owner: string, title: string): Note {
	const at = '2026-01-01T00:00:00.000Z';
	return { id, owner, title, body: '', tags: [], created_at: at, updated_at: at };
}

vi.mock('$lib/notes/store.svelte', async (importOriginal) => {
	const m = await importOriginal<typeof import('$lib/notes/store.svelte')>();
	const source = {
		list: async () => ({
			notes: [note('walk', ME, 'Beach walk'), note('nh', MIRA, 'Night herons')],
			cached: false
		}),
		neighbors: async (): Promise<Neighbors> => ({
			me: ME,
			stubs: [{ id: 'tp', title: 'Tidepools', owner: MIRA, to: ['walk'] }],
			people: [
				{ id: ME, handle: 'dev', hue: 170 },
				{ id: MIRA, handle: 'mira', hue: 330 }
			]
		}),
		discover: async (id: string, from: string) => {
			asked.push(`${id} ${from}`);
			return new Promise<Note>(() => {});
		}
	} as unknown as NotesSource;
	return { ...m, notes: new m.NotesStore(source) };
});

const { notes } = await import('$lib/notes/store.svelte');

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

function render(body: string) {
	target = document.createElement('div');
	document.body.append(target);
	app = mount(Md, { target, props: { id: 'walk', body, onlink: () => {}, onblocktap: () => {} } });
	flushSync();
}

const link = (title: string) =>
	[...target!.querySelectorAll<HTMLElement>('button.link')].find((b) => b.textContent === title)!;

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
	asked.length = 0;
});

describe('links in the read view', () => {
	it('only carry the owner’s ink to someone else’s page', async () => {
		await notes.load();
		await vi.waitFor(() => expect(notes.me).toBe(ME));
		render('[[Beach walk]], [[Night herons]], [[Tidepools]], [[Sandbar]]');
		const ink = (t: string) => link(t).style.getPropertyValue('--author');
		expect(link('Beach walk').classList.contains('author-ink')).toBe(false);
		expect([ink('Night herons'), ink('Tidepools')]).toEqual(['#ac3973', '#ac3973']);
		expect(link('Sandbar').classList.contains('unresolved')).toBe(true);
		expect(link('Sandbar').classList.contains('author-ink')).toBe(false);
	});

	it('ask nothing on a touch or hover: a touch may be the start of a scroll', () => {
		render('[[Night herons]] and [[Tidepools]]');
		link('Tidepools').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
		link('Tidepools').dispatchEvent(
			new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })
		);
		expect(asked).toEqual([]);
	});
});
