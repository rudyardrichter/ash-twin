import '$lib/styles/tokens.css';
import '$lib/styles/author.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Neighbors, NotesSource, Person } from '$lib/notes/types';

import Who from './Who.svelte';

const ME = 'u-dev';
const MIRA = 'u-mira';
const CARA = 'u-cara';
const NOOR = 'u-noor';

const learned = vi.hoisted(() => [] as string[]);

vi.mock('$lib/notes/store.svelte', async (importOriginal) => {
	const m = await importOriginal<typeof import('$lib/notes/store.svelte')>();
	const source = {
		list: async () => ({ notes: [], cached: false }),
		neighbors: async (): Promise<Neighbors> => ({
			me: ME,
			stubs: [],
			people: [{ id: MIRA, handle: 'mira', hue: 330 }]
		}),
		people: async (ids: string[]): Promise<Person[]> => {
			learned.push(...ids);
			return ids.includes(CARA) ? [{ id: CARA, handle: 'cara', hue: 35 }] : [];
		}
	} as unknown as NotesSource;
	return { ...m, notes: new m.NotesStore(source) };
});

const { notes } = await import('$lib/notes/store.svelte');

const mounted: { target: HTMLElement; app: Record<string, unknown> }[] = [];

function render(id: string): HTMLElement {
	const target = document.createElement('div');
	document.body.append(target);
	mounted.push({ target, app: mount(Who, { target, props: { id } }) });
	flushSync();
	return target;
}

afterEach(() => {
	for (const { target, app } of mounted.splice(0)) {
		void unmount(app);
		target.remove();
	}
});

describe('a handle', () => {
	it('names no one, and asks for no one, before the first neighbors answer', () => {
		expect(render(MIRA).textContent).toBe('');
		expect(learned).toEqual([]);
	});

	it('is drawn in its person’s hue, as the dateline draws one', async () => {
		await notes.load();
		await vi.waitFor(() => expect(notes.me).toBe(ME));
		const who = render(MIRA).querySelector<HTMLElement>('.who.author-ink')!;
		expect(who.textContent).toBe('mira');
		expect(who.style.getPropertyValue('--author')).toBe('#ac3973');
		expect(getComputedStyle(who).fontStyle).toBe('italic');
		expect(learned).toEqual([]);
	});

	it('takes its size from `--who-size`', () => {
		const el = render(MIRA);
		el.style.setProperty('--who-size', '20px');
		expect(getComputedStyle(el.querySelector('.who')!).fontSize).toBe('20px');
	});

	it('is asked for when the store lacks it, and shows once it arrives', async () => {
		const el = render(CARA);
		expect(el.textContent).toBe('');
		await vi.waitFor(() => expect(el.textContent).toBe('cara'));
		expect(learned).toEqual([CARA]);
	});

	it('is asked for once when many rows show it', () => {
		render(NOOR);
		render(NOOR);
		expect(learned.filter((id) => id === NOOR)).toEqual([NOOR]);
	});
});
