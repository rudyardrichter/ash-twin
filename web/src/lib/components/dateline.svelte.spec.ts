import '$lib/styles/tokens.css';
import '$lib/styles/author.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { color } from '$lib/app/color.svelte';
import { USER_KEY } from '$lib/auth/remembered';
import { age } from '$lib/notes/age';
import type { Neighbors, Note, NotesSource, Person } from '$lib/notes/types';

import Dateline from './Dateline.svelte';

const ME = 'u-dev';
const MIRA = 'u-mira';
const CARA = 'u-cara';

localStorage.setItem(USER_KEY, JSON.stringify({ id: ME, handle: 'dev' }));

const learned = vi.hoisted(() => [] as string[]);

vi.mock('$lib/notes/store.svelte', async (importOriginal) => {
	const m = await importOriginal<typeof import('$lib/notes/store.svelte')>();
	const source = {
		list: async () => ({ notes: [], cached: false }),
		neighbors: async (): Promise<Neighbors> => ({
			me: ME,
			stubs: [],
			people: [
				{ id: ME, handle: 'dev', hue: 170 },
				{ id: MIRA, handle: 'mira', hue: 330 }
			]
		}),
		people: async (ids: string[]): Promise<Person[]> => {
			learned.push(...ids);
			return ids.includes(CARA) ? [{ id: CARA, handle: 'cara', hue: 35 }] : [];
		}
	} as unknown as NotesSource;
	return { ...m, notes: new m.NotesStore(source) };
});

const { notes } = await import('$lib/notes/store.svelte');

const MADE = '2026-09-12T14:03:00.000Z';
const LATER = '2026-10-09T08:10:00.000Z';

function note(over: Partial<Note>): Note {
	return {
		id: 'n',
		owner: ME,
		title: 'Tidepools',
		body: '',
		tags: [],
		created_at: MADE,
		updated_at: LATER,
		updated_by: ME,
		...over
	};
}

let target: HTMLElement | null = null;
let app: Record<string, unknown> | null = null;

function render(n: Note): HTMLElement {
	target = document.createElement('div');
	document.body.append(target);
	app = mount(Dateline, { target, props: { note: n } });
	flushSync();
	return target;
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
	target = null;
});

describe('the dateline', () => {
	it('names no one but the viewer before the first neighbors answer', () => {
		const el = render(note({ owner: MIRA, updated_by: MIRA }));
		expect(el.textContent).toBe(`edited ${age(LATER)}`);
		expect(learned).toEqual([]);
	});

	it('names the last editor in their hue, the viewer by handle too', async () => {
		await notes.load();
		await vi.waitFor(() => expect(notes.me).toBe(ME));
		// the viewer's color comes from their prefs
		color.hue = 170;
		const own = render(note({}));
		expect(own.textContent).toBe(`dev edited ${age(LATER)}`);
		expect(own.querySelector<HTMLElement>('.who')!.style.getPropertyValue('--author')).toBe(
			'#39ac99'
		);
		void unmount(app!);
		const hers = render(note({ owner: ME, updated_by: MIRA }));
		const who = hers.querySelector<HTMLElement>('.who')!;
		expect(hers.textContent).toBe(`mira edited ${age(LATER)}`);
		expect(who.style.getPropertyValue('--author')).toBe('#ac3973');
		expect(getComputedStyle(who).fontStyle).toBe('italic');
	});

	it('glows in the dark theme and not in the light one', () => {
		const who = render(note({ owner: ME, updated_by: MIRA })).querySelector<HTMLElement>('.who')!;
		const root = document.documentElement;
		try {
			root.style.colorScheme = 'dark';
			expect(getComputedStyle(who).textShadow).toMatch(/^(?!rgba\(0, 0, 0, 0\)).+ 8px$/);
			root.style.colorScheme = 'light';
			expect(getComputedStyle(who).textShadow).toBe('rgba(0, 0, 0, 0) 0px 0px 8px');
		} finally {
			root.style.colorScheme = '';
		}
	});

	it('says created, naming the owner, while nothing has changed the note since', () => {
		const el = render(note({ owner: MIRA, updated_at: MADE, updated_by: MIRA }));
		expect(el.textContent).toBe(`mira created ${age(MADE)}`);
	});

	it('learns an editor no neighbors answer named, and names them once known', async () => {
		const el = render(note({ owner: MIRA, updated_by: CARA }));
		expect(el.textContent).toBe(`edited ${age(LATER)}`);
		await vi.waitFor(() => expect(el.textContent).toBe(`cara edited ${age(LATER)}`));
		expect(learned).toEqual([CARA]);
	});
});
