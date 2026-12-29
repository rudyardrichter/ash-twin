import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '$lib/styles/author.css';

import { linkInk } from '$lib/notes/author';
import type { Neighbors, Note, NotesSource, Stub } from '$lib/notes/types';

import { anchors } from './author-links';
import { markdownBase } from './editor-core';

const ME = 'u-dev';
const MIRA = 'u-mira';

const fake = vi.hoisted(() => ({
	stubs: [] as Stub[]
}));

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
			stubs: fake.stubs,
			people: [
				{ id: ME, handle: 'dev', hue: 140 },
				{ id: MIRA, handle: 'mira', hue: 330 }
			]
		})
	} as unknown as NotesSource;
	return { ...m, notes: new m.NotesStore(source) };
});

const { notes } = await import('$lib/notes/store.svelte');

let view: EditorView | null = null;

function mount(doc: string): EditorView {
	const parent = document.createElement('div');
	document.body.append(parent);
	view = new EditorView({ parent, doc, extensions: markdownBase(linkInk) });
	return view;
}

const marked = (v: EditorView) =>
	[...v.dom.querySelectorAll<HTMLElement>('.author-ink.anchor')].map((m) => [
		m.textContent,
		m.style.getPropertyValue('--author')
	]);

afterEach(() => {
	view?.dom.parentElement?.remove();
	view?.destroy();
	view = null;
});

describe('anchors', () => {
	it('finds each title, the half before a pipe trimmed, and none in a code span', () => {
		const text = 'a [[One]] b [[ Two | alias]] `[[Three]]` [[|x]] [[Four';
		expect(anchors(text, 10)).toEqual([
			{ from: 14, to: 17, title: 'One' },
			{ from: 25, to: 28, title: 'Two' }
		]);
	});

	it('ends an unclosed `[[` at the next one, as the reader does', () => {
		expect(anchors('[[oops see [[Real]] and [[[a]]')).toEqual([
			{ from: 13, to: 17, title: 'Real' },
			{ from: 26, to: 28, title: '[a' }
		]);
	});
});

describe('authorLinks', () => {
	it('only marks links to someone else’s page, in the owner’s color at rest', async () => {
		fake.stubs = [{ id: 'tp', title: 'Tidepools', owner: MIRA, to: ['walk'] }];
		await notes.load();
		await vi.waitFor(() => expect(notes.me).toBe(ME));
		const v = mount(
			'[[Beach walk]] and [[Night herons]] past the [[tidepools]]\n[[Sandbar]] `[[Night herons]]`'
		);
		expect(marked(v)).toEqual([
			['Night herons', '#ac3973'],
			['tidepools', '#ac3973']
		]);
		const rest = getComputedStyle(v.dom.querySelector('.anchor')!).textDecorationColor;
		// a relative color computes to `color(srgb r g b)`, channels in 0..1
		const scale = rest.startsWith('color(') ? 255 : 1;
		const [r, g, b] = rest
			.match(/[\d.]+/g)!
			.map(Number)
			.map((c) => c * scale);
		// hsl(330 34% 45%), less what the hue loses through #rrggbb
		expect(Math.abs(r! - 154)).toBeLessThan(3);
		expect(Math.abs(g! - 76)).toBeLessThan(3);
		expect(Math.abs(b! - 115)).toBeLessThan(3);
	});

	it('wraps the highlighter’s underline, so one line shows, in the owner’s color', () => {
		const v = mount('[[Night herons]]');
		const mark = v.dom.querySelector<HTMLElement>('.anchor')!;
		const lines = [mark, ...mark.querySelectorAll<HTMLElement>('*')].map((el) => {
			const cs = getComputedStyle(el);
			return [cs.textDecorationLine, cs.textDecorationColor, cs.textUnderlineOffset];
		});
		expect(new Set(lines.map((l) => l.join())).size).toBe(1);
		expect(mark.closest('.cm-line')!.querySelector('.anchor')).toBe(mark);
		expect(mark.parentElement!.classList.contains('cm-line')).toBe(true);
	});

	it('marks a dangling link once its page arrives, with no edit', async () => {
		const v = mount('down to [[Sandbar]]');
		expect(marked(v)).toEqual([]);
		fake.stubs = [{ id: 'sb', title: 'Sandbar', owner: MIRA, to: [] }];
		await notes.refresh();
		await vi.waitFor(() => expect(marked(v)).toEqual([['Sandbar', '#ac3973']]));
	});

	it('marks no link inside code, fenced or inline', () => {
		const v = mount(
			'```\n[[Night herons]]\n```\n\n    [[Night herons]]\n\n`[[Night herons]]` [[Night herons]]'
		);
		expect(marked(v)).toEqual([['Night herons', '#ac3973']]);
		expect(v.state.doc.toString().lastIndexOf('[[Night herons]]')).toBe(
			v.posAtDOM(v.dom.querySelector('.anchor')!) - 2
		);
	});

	it('follows an edit that turns a link into someone else’s', async () => {
		const v = mount('[[Beach walk]]');
		v.dispatch({ changes: { from: 2, to: 12, insert: 'Night herons' } });
		expect(marked(v)).toEqual([['Night herons', '#ac3973']]);
	});
});
