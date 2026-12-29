import '../../routes/layout.css';
import '$lib/styles/tokens.css';
import '$lib/styles/base.css';
import '$lib/styles/author.css';
import '$lib/styles/menu.css';

import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Readers as Answer, ReadersState } from '$lib/api/client';
import { notice } from '$lib/app/notice.svelte';
import { BOX_DIAL } from '$lib/app/prefs.svelte';
import { colorOf } from '$lib/notes/author';
import type { Neighbors, Note, NotesSource, Person } from '$lib/notes/types';

import Readers, { matchHandles, typedHandle } from './Readers.svelte';

const ME = 'u-dev';
const dev: Person = { id: ME, handle: 'dev', hue: 170 };
const mira: Person = { id: 'u-mira', handle: 'mira', hue: 330 };
const cara: Person = { id: 'u-cara', handle: 'cara', hue: 35 };
const dana: Person = { id: 'u-dana', handle: 'dana', hue: 200 };
const dan: Person = { id: 'u-dan', handle: 'dan', hue: null };

const api = vi.hoisted(() => ({ readers: vi.fn(), setReaders: vi.fn() }));

vi.mock('$lib/api/client', async (actual) => ({
	...(await actual<typeof import('$lib/api/client')>()),
	readers: api.readers,
	setReaders: api.setReaders
}));

vi.mock('$lib/notes/store.svelte', async (importOriginal) => {
	const m = await importOriginal<typeof import('$lib/notes/store.svelte')>();
	const source = {
		list: async () => ({ notes: [], cached: false, cursor: 0 }),
		// dana is before dan, so the map's order alone would never put dan first
		neighbors: async (): Promise<Neighbors> => ({
			me: ME,
			stubs: [],
			people: [dev, mira, cara, dana, dan]
		}),
		follow: () => () => {}
	} as unknown as NotesSource;
	return { ...m, notes: new m.NotesStore(source) };
});

const { ApiError } = await import('$lib/api/client');
const { notes } = await import('$lib/notes/store.svelte');

const ID = 'n-journal';

function note(over: Partial<Note> = {}): Note {
	return {
		id: ID,
		owner: ME,
		title: 'Journal',
		body: 'Slept badly.',
		tags: [],
		created_at: '2026-01-01T00:00:00.000Z',
		updated_at: '2026-01-02T00:00:00.000Z',
		...over
	};
}

const FLAGS: Record<ReadersState, Partial<Note>> = {
	public: { private: false, shared: false },
	private: { private: true, shared: false },
	shared: { private: true, shared: true }
};

type Put = Answer & { note: Note };

let server: Person[] = [];

function answered(to: ReadersState, people: Person[] = []): Put {
	server = people;
	return { note: { ...notes.byId(ID)!, ...FLAGS[to] }, state: to, people };
}

const crowd = (n: number): Person[] =>
	Array.from({ length: n }, (_, i) => ({
		id: `u-${i}`,
		handle: `reader-number-${i}`,
		hue: i * 30
	}));

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

let host: HTMLElement;
let comp: Record<string, unknown> | null = null;
let asked: unknown;

const card = () => host.querySelector<HTMLElement>('.readers')!;
const row = (word: string) =>
	[...host.querySelectorAll<HTMLButtonElement>('.opt')].find((b) => b.textContent.trim() === word)!;
const chosen = () => host.querySelector('.opt.chosen')?.textContent.trim();
const under = () => host.querySelector<HTMLElement>('.under');
const area = () => host.querySelector<HTMLElement>('.list')!;
const readers = () => [...host.querySelectorAll('.person .handle')].map((h) => h.textContent);
const x = (handle: string) =>
	host.querySelector<HTMLButtonElement>(`.x[aria-label="remove ${handle}"]`)!;
const field = () => host.querySelector<HTMLInputElement>('.field');
const offers = () => [...host.querySelectorAll('.offer .handle')].map((h) => h.textContent);
const offer = (text: string) =>
	[...host.querySelectorAll<HTMLButtonElement>('.offer')].find(
		(o) => o.querySelector('.handle')!.textContent === text
	)!;
const marked = () => host.querySelector('.offer.sel .handle')?.textContent;
const settle = async () => {
	await new Promise((r) => setTimeout(r));
	flushSync();
};

/** As in a pane, the row comes from the store on every read. */
async function open(
	stored: Note,
	list: Person[] | Promise<Answer> = [],
	props: { phone?: boolean; onexit?: () => void } = {}
) {
	notes.all = [stored, ...notes.all.filter((n) => n.id !== ID)];
	server = list instanceof Promise ? [] : list;
	api.readers.mockImplementation(
		async () => ({ state: 'public', people: server }) satisfies Answer
	);
	if (list instanceof Promise) api.readers.mockImplementationOnce(() => list);
	host = document.createElement('div');
	host.className = 'menu-card';
	host.style.width = props.phone ? '390px' : '260px';
	document.body.append(host);
	comp = mount(Readers, {
		target: host,
		props: {
			get note() {
				return notes.byId(ID)!;
			},
			asks: () => asked,
			...props
		}
	});
	await settle();
}

function close() {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
}

beforeEach(async () => {
	api.readers.mockReset();
	api.setReaders.mockReset();
	notice.clear();
	asked = undefined;
	if (notes.me === null) {
		await notes.load();
		await vi.waitFor(() => expect(notes.me).toBe(ME));
	}
	notes.all = [];
});

afterEach(close);

describe('who can read a note', () => {
	it('shows the note’s state and an empty list until the answer', async () => {
		const list = deferred<Answer>();
		await open(note(FLAGS.shared), list.promise);
		expect(api.readers).toHaveBeenCalledWith(ID);
		expect(chosen()).toBe('people');
		expect(readers()).toEqual([]);
		expect(field()).not.toBeNull();
		expect(document.activeElement).not.toBe(field());
		list.resolve({ state: 'shared', people: [mira] });
		await settle();
		expect(readers()).toEqual(['mira']);
		expect(area().inert).toBe(false);
		expect(area().classList.contains('dim')).toBe(false);
	});

	it('draws each person as a row in their hue, dim while the state is not people', async () => {
		await open(note(FLAGS.private), [mira, cara]);
		expect(chosen()).toBe('private');
		expect(readers()).toEqual(['cara', 'mira']);
		const person = host.querySelector<HTMLElement>('.person.author-ink:last-child')!;
		expect(person.style.getPropertyValue('--author')).toBe('#ac3973');
		expect(person.textContent).toBe('mira×');
		const hue = getComputedStyle(person.querySelector('.handle')!).color;
		expect(hue).not.toBe(getComputedStyle(row('private')).color);
		expect(hue).not.toBe(getComputedStyle(row('people')).color);
		expect(area().classList.contains('dim')).toBe(true);
		expect(area().inert).toBe(true);
		expect(getComputedStyle(x('mira')).visibility).toBe('hidden');
		expect(field()).toBeNull();
	});

	it('marks a pressed row at once, and the answer’s row replaces the stored one', async () => {
		const put = deferred<Put>();
		api.setReaders.mockReturnValue(put.promise);
		await open(note());
		expect(chosen()).toBe('public');
		await userEvent.click(row('private'));
		expect(chosen()).toBe('private');
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'private', undefined);
		expect(chosen()).toBe('private');
		expect(notes.byId(ID)?.private).toBeFalsy();
		put.resolve(answered('private'));
		await settle();
		expect(chosen()).toBe('private');
		expect(notes.byId(ID)).toMatchObject({ private: true, shared: false });
	});

	it('sends nothing for the row that is already chosen', async () => {
		await open(note(FLAGS.private));
		await userEvent.click(row('private'));
		expect(api.setReaders).not.toHaveBeenCalled();
	});

	it('marks “people” with nobody chosen, opens the field, and tells the server nothing', async () => {
		await open(note());
		expect(under()).toBeNull();
		await userEvent.click(row('people'));
		await settle();
		expect(chosen()).toBe('people');
		expect(area().classList.contains('dim')).toBe(false);
		expect(field()!.placeholder).toBe('add people');
		expect(document.activeElement).toBe(field());
		expect(offers()).toEqual([]);
		expect(api.setReaders).not.toHaveBeenCalled();
		expect(notes.byId(ID)?.private).toBeFalsy();

		await userEvent.click(row('public'));
		await settle();
		expect(chosen()).toBe('public');
		expect(under()).toBeNull();
		expect(api.setReaders).not.toHaveBeenCalled();
	});

	it('tells the server of “people” with the first person', async () => {
		await open(note());
		await userEvent.click(row('people'));
		await settle();
		api.setReaders.mockImplementation(async () => answered('shared', [mira]));
		await userEvent.keyboard('mi');
		expect(field()!.value).toBe('mi');
		expect(offers()).toEqual(['mira', 'look up mi']);
		expect(marked()).toBe('mira');
		await userEvent.keyboard('{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['mira']);
		expect(readers()).toEqual(['mira']);
		expect(chosen()).toBe('people');
		expect(notes.byId(ID)).toMatchObject({ private: true, shared: true });
		expect(field()!.value).toBe('');
		expect(offers()).toEqual([]);
		expect(document.activeElement).toBe(field());
	});

	it('keeps the field for the next person after an add', async () => {
		await open(note());
		await userEvent.click(row('people'));
		await settle();
		api.setReaders.mockImplementation(async () => answered('shared', [mira]));
		await userEvent.keyboard('mira{Enter}');
		await settle();
		api.setReaders.mockImplementation(async () => answered('shared', [mira, cara]));
		await userEvent.keyboard('ca{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenLastCalledWith(ID, 'shared', ['mira', 'cara']);
		expect(readers()).toEqual(['cara', 'mira']);
		const fresh = [...host.querySelectorAll('.person.fresh .handle')].map((h) => h.textContent);
		expect(fresh).toEqual(['cara']);
	});

	it('lists the people by handle, whatever the order of the answer and the case', async () => {
		await open(note(FLAGS.shared), [mira, dan, { id: 'u-bo', handle: 'Bo', hue: null }, cara]);
		expect(readers()).toEqual(['Bo', 'cara', 'dan', 'mira']);
	});

	it('scrolls the list to a person just added', async () => {
		const zora: Person = { id: 'u-zora', handle: 'zora', hue: 90 };
		await open(note(FLAGS.shared), crowd(12));
		api.setReaders.mockImplementation(async () => answered('shared', [zora, ...crowd(12)]));
		await userEvent.click(field()!);
		await userEvent.keyboard('zora{Enter}');
		await settle();
		expect(readers().at(-1)).toBe('zora');
		const row = host.querySelector('.person:last-child')!.getBoundingClientRect();
		expect(row.bottom).toBeLessThanOrEqual(area().getBoundingClientRect().bottom + 1 / 32);
	});

	it('draws an offer in the person’s hue, and the last row in no hue', async () => {
		await open(note(FLAGS.shared), [cara]);
		await userEvent.click(field()!);
		await userEvent.keyboard('m');
		const known = host.querySelector<HTMLElement>('.offer.author-ink')!;
		expect(known.style.getPropertyValue('--author')).toBe(colorOf(mira));
		const last = offer('look up m');
		expect(last.classList.contains('author-ink')).toBe(false);
		const ink = (el: Element) => getComputedStyle(el.querySelector('.typed')!).color;
		expect(ink(known)).not.toBe(ink(last));
		expect(getComputedStyle(known).color).not.toBe(getComputedStyle(last).color);
	});

	it('draws a ring before each row, and fills the ring of the marked row alone', async () => {
		api.setReaders.mockImplementation(async (_id: string, to: ReadersState) => answered(to));
		await open(note());
		const ring = (word: string) => getComputedStyle(row(word), '::before');
		const filled = () =>
			['public', 'private', 'people'].filter((word) => ring(word).backgroundImage !== 'none');
		const pressed = () =>
			[...host.querySelectorAll('.opt')].map((b) => b.getAttribute('aria-pressed'));
		for (const word of ['public', 'private', 'people']) {
			expect(parseFloat(ring(word).width)).toBe(12);
			expect(ring(word).opacity).toBe('1');
		}
		expect(filled()).toEqual(['public']);
		expect(pressed()).toEqual(['true', 'false', 'false']);
		await userEvent.click(row('private'));
		await settle();
		expect(filled()).toEqual(['private']);
		expect(pressed()).toEqual(['false', 'true', 'false']);
	});

	it('draws the readers and the field in the block of the “people” row while it is marked', async () => {
		const ground = (el: Element) => getComputedStyle(el).backgroundColor;
		await open(note(FLAGS.shared), [mira]);
		expect(ground(under()!)).toBe(ground(row('people')));
		expect(under()!.getBoundingClientRect().top).toBe(row('people').getBoundingClientRect().bottom);
		expect(getComputedStyle(row('people')).borderBottomLeftRadius).toBe('0px');
		close();
		await open(note(FLAGS.private), [mira]);
		expect(ground(under()!)).not.toBe(ground(row('private')));
		expect(getComputedStyle(row('private')).borderBottomLeftRadius).not.toBe('0px');
	});

	it('sends “shared” for “people” when someone is chosen, active or paused', async () => {
		api.setReaders.mockImplementation(async () => answered('shared', [mira]));
		await open(note(FLAGS.private), [mira]);
		await userEvent.click(row('people'));
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', undefined);
		expect(chosen()).toBe('people');
		expect(area().inert).toBe(false);
		expect(document.activeElement).toBe(field());
	});

	it('waits for the list before it decides what “people” sends', async () => {
		const list = deferred<Answer>();
		api.setReaders.mockImplementation(async () => answered('shared', [mira]));
		await open(note(FLAGS.private), list.promise);
		await userEvent.click(row('people'));
		expect(chosen()).toBe('people');
		expect(api.setReaders).not.toHaveBeenCalled();
		server = [mira];
		list.resolve({ state: 'private', people: server });
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', undefined);
	});

	it('removes a person with ×, at once, by sending the list without them', async () => {
		const put = deferred<Put>();
		api.setReaders.mockReturnValue(put.promise);
		await open(note(FLAGS.shared), [mira, cara]);
		await userEvent.click(x('mira'));
		expect(readers()).toEqual(['cara']);
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['cara']);
		expect(readers()).toEqual(['cara']);
		put.resolve(answered('shared', [cara]));
		await settle();
		expect(readers()).toEqual(['cara']);
		expect(chosen()).toBe('people');
	});

	it('shows “private” once the last person is removed', async () => {
		api.setReaders.mockImplementation(async () => answered('private'));
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(x('mira'));
		await settle();
		expect(api.setReaders).toHaveBeenCalledWith(ID, 'shared', []);
		expect(chosen()).toBe('private');
		expect(readers()).toEqual([]);
		expect(under()).toBeNull();
	});

	it('marks the first match, and Enter sends the whole list with that person', async () => {
		api.setReaders.mockImplementation(async () => answered('shared', [mira, cara]));
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('C');
		expect(field()!.value).toBe('c');
		expect(marked()).toBe('cara');
		await userEvent.keyboard('{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['mira', 'cara']);
		expect(readers()).toEqual(['cara', 'mira']);
	});

	it('offers neither the owner nor a person already chosen', async () => {
		await open(note(FLAGS.shared), [dana]);
		await userEvent.click(field()!);
		await userEvent.keyboard('d');
		expect(offers()).toEqual(['dan', 'look up d']);
		await userEvent.keyboard('e');
		expect(offers()).toEqual(['look up de']);
	});

	it('moves the mark with the arrows, and Enter adds the marked person', async () => {
		api.setReaders.mockImplementation(async () => answered('shared', [dan]));
		await open(note());
		await userEvent.click(row('people'));
		await settle();
		await userEvent.keyboard('da');
		expect(offers()).toEqual(['dana', 'dan', 'look up da']);
		expect(marked()).toBe('dana');
		await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
		expect(marked()).toBe('look up da');
		await userEvent.keyboard('{ArrowUp}');
		expect(marked()).toBe('dan');
		expect(field()!.getAttribute('aria-activedescendant')).toBe(
			host.querySelector('.offer.sel')!.id
		);
		await userEvent.keyboard('{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['dan']);
	});

	it('starts the mark at the top again when the typed text changes', async () => {
		await open(note());
		await userEvent.click(row('people'));
		await settle();
		await userEvent.keyboard('da{ArrowDown}');
		expect(marked()).toBe('dan');
		await userEvent.keyboard('n');
		expect(offers()).toEqual(['dan', 'dana']);
		expect(marked()).toBe('dan');
		await userEvent.keyboard('{ArrowUp}{ArrowUp}');
		expect(marked()).toBe('dan');
	});

	it('adds the person of a pressed offer, and leaves the cursor in the field', async () => {
		api.setReaders.mockImplementation(async () => answered('shared', [dan]));
		await open(note());
		await userEvent.click(row('people'));
		await settle();
		await userEvent.keyboard('da');
		await userEvent.click(offer('dan'));
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['dan']);
		expect(readers()).toEqual(['dan']);
		expect(field()!.value).toBe('');
		expect(document.activeElement).toBe(field());
	});

	it('sends the typed text for the last row, though a known handle starts with it', async () => {
		api.setReaders.mockImplementation(async () => answered('private'));
		await open(note());
		await userEvent.click(row('people'));
		await settle();
		await userEvent.keyboard('da');
		await userEvent.click(offer('look up da'));
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['da']);
	});

	it('sends what was typed when nobody matches, and adds the answer’s person', async () => {
		const noor: Person = { id: 'u-noor', handle: 'noor', hue: 90 };
		api.setReaders.mockImplementation(async () => answered('shared', [noor]));
		await open(note(FLAGS.private));
		await userEvent.click(row('people'));
		await settle();
		await userEvent.keyboard('@No_or');
		expect(field()!.value).toBe('noor');
		expect(offers()).toEqual(['look up noor']);
		expect(marked()).toBe('look up noor');
		await userEvent.keyboard('{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['noor']);
		expect(readers()).toEqual(['noor']);
		expect(notes.person('u-noor')).toEqual(noor);
	});

	it('closes the offers at Enter, before the server answers', async () => {
		const put = deferred<Put>();
		api.setReaders.mockReturnValue(put.promise);
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('ca{Enter}');
		expect(field()!.value).toBe('ca');
		expect(offers()).toEqual([]);
		put.resolve(answered('shared', [mira, cara]));
		await settle();
		expect(field()!.value).toBe('');
	});

	it('empties the field on Escape, and lets Escape in an empty field close the card', async () => {
		const closes = vi.fn();
		const exits = vi.fn();
		window.addEventListener('keydown', closes);
		await open(note(FLAGS.shared), [mira], { onexit: exits });

		await userEvent.click(field()!);
		await userEvent.keyboard('{Enter}');
		await settle();
		expect(api.setReaders).not.toHaveBeenCalled();

		await userEvent.keyboard('ca');
		await userEvent.keyboard('{Escape}');
		await settle();
		expect(field()!.value).toBe('');
		expect(offers()).toEqual([]);
		expect(document.activeElement).toBe(field());
		// the sheet and the card close on a keydown that reaches the window
		expect(closes).not.toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }));
		expect(exits).not.toHaveBeenCalled();
		await userEvent.keyboard('{Escape}');
		expect(closes).toHaveBeenCalledWith(expect.objectContaining({ key: 'Escape' }));
		expect(exits).toHaveBeenCalledOnce();
		window.removeEventListener('keydown', closes);

		await userEvent.keyboard('ca');
		field()!.blur();
		await settle();
		expect(field()!.value).toBe('ca');
		expect(api.setReaders).not.toHaveBeenCalled();
	});

	it('keeps the field and its letters at a press on “people”', async () => {
		api.setReaders.mockImplementation(async () => answered('shared', [mira, cara]));
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('ca');
		await userEvent.click(row('people'));
		await settle();
		expect(field()!.value).toBe('ca');
		expect(document.activeElement).toBe(field());
		await userEvent.keyboard('{Enter}');
		await settle();
		expect(readers()).toEqual(['cara', 'mira']);
	});

	it('drops the letters at a press on another row', async () => {
		api.setReaders.mockImplementation(async (_id: string, to: ReadersState) =>
			answered(to, [mira])
		);
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('ca');
		await userEvent.click(row('private'));
		await settle();
		expect(field()).toBeNull();
		await userEvent.click(row('people'));
		await settle();
		expect(field()!.value).toBe('');
		expect(offers()).toEqual([]);
	});

	it('shakes the field for a handle nobody has until the next letter', async () => {
		api.setReaders.mockRejectedValue(new ApiError(422, 'no user has the handle "zed"'));
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('zed{Enter}');
		await settle();
		expect(host.querySelector('.field.refused')).not.toBeNull();
		expect(offers()).toEqual([]);
		await userEvent.keyboard('{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenCalledOnce();
		expect(host.querySelector('.offers')).toBeNull();
		await userEvent.keyboard('a');
		expect(host.querySelector('.field.refused')).toBeNull();
		expect(offers()).toEqual(['look up zeda']);
	});

	it('sends presses in order, and only the newest answer settles the card', async () => {
		const first = deferred<Put>();
		const second = deferred<Put>();
		api.setReaders.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		await open(note(FLAGS.shared), [mira, cara, dana]);
		await userEvent.click(x('mira'));
		await userEvent.click(x('cara'));
		await settle();
		expect(readers()).toEqual(['dana']);
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['cara', 'dana']);
		first.resolve(answered('shared', [cara, dana]));
		await settle();
		expect(api.setReaders).toHaveBeenLastCalledWith(ID, 'shared', ['dana']);
		expect(readers()).toEqual(['dana']);
		second.resolve(answered('shared', [dana]));
		await settle();
		expect(readers()).toEqual(['dana']);
	});

	it('makes each list at its turn, so a removal keeps a person on the way', async () => {
		const first = deferred<Put>();
		const second = deferred<Put>();
		api.setReaders.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		await open(note(FLAGS.shared), [mira, cara]);
		await userEvent.click(field()!);
		await userEvent.keyboard('dan{Enter}');
		await userEvent.click(x('cara'));
		await settle();
		expect(readers()).toEqual(['mira']);
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['mira', 'cara', 'dan']);
		first.resolve(answered('shared', [mira, cara, dan]));
		await settle();
		expect(api.setReaders).toHaveBeenLastCalledWith(ID, 'shared', ['mira', 'dan']);
		expect(readers()).toEqual(['dan', 'mira']);
		second.resolve(answered('shared', [mira, dan]));
		await settle();
		expect(readers()).toEqual(['dan', 'mira']);
		expect(chosen()).toBe('people');
	});

	it('keeps a person whom another device chose after the card’s last answer', async () => {
		api.setReaders.mockImplementation(async () => answered('shared', [cara]));
		await open(note(FLAGS.shared), [mira]);
		server = [mira, cara];
		await userEvent.click(x('mira'));
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['cara']);
		expect(readers()).toEqual(['cara']);
		expect(chosen()).toBe('people');
	});

	it('lets a press during the read of the people for “people” decide', async () => {
		const list = deferred<Answer>();
		api.setReaders.mockImplementation(async (_id: string, to: ReadersState) =>
			answered(to, [mira])
		);
		await open(note(), [mira]);
		api.readers.mockImplementationOnce(() => list.promise);
		await userEvent.click(row('people'));
		expect(chosen()).toBe('people');
		await userEvent.click(row('private'));
		expect(chosen()).toBe('private');
		list.resolve({ state: 'public', people: [mira] });
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'private', undefined);
		expect(chosen()).toBe('private');
		expect(notes.byId(ID)).toMatchObject({ private: true, shared: false });
	});

	it('shows the newest press while the answer to an older one comes', async () => {
		const first = deferred<Put>();
		const second = deferred<Put>();
		api.setReaders.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		await open(note(), [mira]);
		await userEvent.click(row('people'));
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', undefined);
		await userEvent.click(row('private'));
		expect(chosen()).toBe('private');
		first.resolve(answered('shared', [mira]));
		await settle();
		expect(notes.byId(ID)).toMatchObject({ private: true, shared: true });
		expect(chosen()).toBe('private');
		expect(api.setReaders).toHaveBeenLastCalledWith(ID, 'private', undefined);
		second.resolve(answered('private', [mira]));
		await settle();
		expect(chosen()).toBe('private');
		expect(notes.byId(ID)).toMatchObject({ private: true, shared: false });
	});

	it('leaves the field alone at an add’s answer when its text has changed', async () => {
		const put = deferred<Put>();
		api.setReaders.mockReturnValue(put.promise);
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('ca{Enter}');
		await userEvent.keyboard('{Backspace}{Backspace}da');
		expect(field()!.value).toBe('da');
		put.resolve(answered('shared', [mira, cara]));
		await settle();
		expect(readers()).toEqual(['cara', 'mira']);
		expect(field()?.value).toBe('da');
	});

	it('offers nothing, and sends nothing, for the owner’s handle and for a reader’s', async () => {
		await open(note(FLAGS.shared), [{ id: 'u-quin', handle: 'Quin', hue: null }]);
		await userEvent.click(field()!);
		for (const handle of ['dev', 'quin']) {
			await userEvent.keyboard(handle);
			expect(offers()).toEqual([]);
			expect(host.querySelector('.offers')).toBeNull();
			expect(field()!.getAttribute('aria-controls')).toBeNull();
			await userEvent.keyboard('{Enter}');
			await settle();
			expect(field()!.value).toBe('');
		}
		expect(api.setReaders).not.toHaveBeenCalled();
		expect(notice.text).toBeNull();
	});

	it('adds at a space or a comma as at Enter', async () => {
		api.setReaders.mockImplementation(async () => answered('shared', [mira]));
		await open(note(FLAGS.shared));
		await userEvent.click(field()!);
		await userEvent.keyboard('mi ');
		await settle();
		expect(api.setReaders).toHaveBeenLastCalledWith(ID, 'shared', ['mira']);
		api.setReaders.mockImplementation(async () => answered('shared', [mira, cara]));
		await userEvent.keyboard('cara,');
		await settle();
		expect(api.setReaders).toHaveBeenLastCalledWith(ID, 'shared', ['mira', 'cara']);
		expect(field()!.value).toBe('');
	});

	it('ignores Enter and the arrows while an add is on its way, and opens the offers again when it fails', async () => {
		const put = deferred<Put>();
		api.setReaders.mockReturnValue(put.promise);
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('da{Enter}');
		expect(offers()).toEqual([]);
		await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['mira', 'dana']);
		put.reject(new Error('offline'));
		await settle();
		expect(field()!.value).toBe('da');
		expect(offers()).toEqual(['dana', 'dan', 'look up da']);
		expect(marked()).toBe('dana');
	});

	it('moves the mark to the offer under the pointer', async () => {
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('da');
		expect(marked()).toBe('dana');
		await userEvent.hover(offer('look up da'));
		expect(marked()).toBe('look up da');
		await userEvent.keyboard('{ArrowUp}');
		expect(marked()).toBe('dan');
	});

	it('counts the readers on the “people” row', async () => {
		await open(note(FLAGS.private), [mira, cara]);
		expect(row('people').dataset.count).toBe('2');
		expect(getComputedStyle(row('people'), '::after').content).toBe('"2"');
		expect(row('private').dataset.count).toBeUndefined();
		close();
		await open(note(FLAGS.shared));
		expect(row('people').dataset.count).toBeUndefined();
	});

	it('reads the people again at a press on “people” after an ask that failed', async () => {
		api.readers.mockRejectedValueOnce(new Error('offline'));
		api.setReaders.mockImplementation(async () => answered('shared', [mira]));
		await open(note(), [mira]);
		expect(readers()).toEqual([]);
		await userEvent.click(row('people'));
		await settle();
		expect(api.readers).toHaveBeenCalledTimes(2);
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', undefined);
		expect(readers()).toEqual(['mira']);
	});

	it('shows a shared note’s people at a press on “people” after an ask that failed', async () => {
		api.readers.mockRejectedValueOnce(new Error('offline'));
		await open(note(FLAGS.shared), [mira]);
		expect(chosen()).toBe('people');
		expect(readers()).toEqual([]);
		expect(notice.text).toBeNull();
		await userEvent.click(row('people'));
		await settle();
		expect(readers()).toEqual(['mira']);
		expect(api.setReaders).not.toHaveBeenCalled();
	});

	it('adds to the people the server has after an ask that failed', async () => {
		api.readers.mockRejectedValueOnce(new Error('offline'));
		api.setReaders.mockImplementation(async () => answered('shared', [mira, cara]));
		await open(note(FLAGS.shared), [mira]);
		await userEvent.click(field()!);
		await userEvent.keyboard('ca{Enter}');
		await settle();
		expect(api.setReaders).toHaveBeenCalledExactlyOnceWith(ID, 'shared', ['mira', 'cara']);
		expect(readers()).toEqual(['cara', 'mira']);
	});

	it('says so and changes nothing when the people cannot be read', async () => {
		await open(note());
		api.readers.mockRejectedValue(new Error('offline'));
		await userEvent.click(row('people'));
		await settle();
		expect(notice.text).toBe("Couldn't change who can read this note.");
		expect(chosen()).toBe('public');
		expect(under()).toBeNull();
		expect(api.setReaders).not.toHaveBeenCalled();
	});
});

describe('a change the server refuses', () => {
	it('names the public note that has the title, and shows the state before the press', async () => {
		api.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		await open(note(FLAGS.private), [mira]);
		const before = card().getBoundingClientRect();
		await userEvent.click(row('public'));
		await settle();
		expect(notice.text).toBe("There's already a public note called Journal.");
		expect(notice.parts).toContainEqual({ text: 'Journal', title: true });
		expect(chosen()).toBe('private');
		expect(readers()).toEqual(['mira']);
		expect(host.textContent).not.toContain('already');
		expect(card().getBoundingClientRect()).toEqual(before);
	});

	it('names the viewer’s private note toward “private”, also one the corpus lacks', async () => {
		api.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		await open(note());
		await userEvent.click(row('private'));
		await settle();
		expect(notice.text).toBe('You already have a private note called Journal.');
		expect(notice.parts).toContainEqual({ text: 'Journal', title: true });
		expect(chosen()).toBe('public');
	});

	it('names the title the doc asks for, which a draft’s row does not have', async () => {
		api.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		asked = 'Diary';
		await open(note({ title: 'Slept badly.', titled: false, ...FLAGS.private }));
		await userEvent.click(row('public'));
		await settle();
		expect(notice.text).toBe('You already have a private note called Diary.');
	});

	it('names the viewer’s other private note that has the title the doc asks for', async () => {
		api.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		asked = 'Diary';
		await open(note(FLAGS.private));
		notes.all = [...notes.all, note({ id: 'n-other', title: 'diary', private: true })];
		await userEvent.click(row('public'));
		await settle();
		expect(notice.text).toBe('You already have a private note called Diary.');
		expect(chosen()).toBe('private');
	});

	it('does not count someone else’s private note, a draft or a public note', async () => {
		api.setReaders.mockRejectedValue(new ApiError(409, 'held'));
		await open(note(FLAGS.private));
		notes.all = [
			...notes.all,
			note({ id: 'n-hers', owner: mira.id, private: true, shared: true }),
			note({ id: 'n-draft', private: true, titled: false }),
			note({ id: 'n-public', owner: mira.id })
		];
		await userEvent.click(row('public'));
		await settle();
		expect(notice.text).toBe("There's already a public note called Journal.");
	});

	it('names a handle nobody has, and keeps the field and the mark of “people”', async () => {
		api.setReaders.mockRejectedValue(new ApiError(422, 'no user has the handle "zed"'));
		await open(note());
		await userEvent.click(row('people'));
		await settle();
		const before = card().getBoundingClientRect();
		await userEvent.keyboard('zed{Enter}');
		await settle();
		expect(host.querySelector('.field.refused')).not.toBeNull();
		expect(api.setReaders).toHaveBeenCalledWith(ID, 'shared', ['zed']);
		expect(notice.text).toBe("There's no one called zed.");
		expect(chosen()).toBe('people');
		expect(field()?.value).toBe('zed');
		expect(readers()).toEqual([]);
		expect(host.textContent).not.toContain('no one');
		expect(card().getBoundingClientRect()).toEqual(before);
	});

	it('puts a removed person back, with the general message for any other failure', async () => {
		api.setReaders.mockRejectedValue(new Error('offline'));
		await open(note(FLAGS.shared), [mira, cara]);
		await userEvent.click(x('mira'));
		await settle();
		expect(notice.text).toBe("Couldn't change who can read this note.");
		expect(readers()).toEqual(['cara', 'mira']);
		expect(chosen()).toBe('people');
	});
});

describe('the card’s size', () => {
	const height = () => card().getBoundingClientRect().height;
	const left = (el: Element) => el.getBoundingClientRect().left;
	const FIELD = 4 + 30 + 8;

	it('is three rows until “people” is marked, and no row moves when it is', async () => {
		api.setReaders.mockImplementation(async (_id: string, to: ReadersState) => answered(to));
		await open(note());
		expect(height()).toBe(3 * 34);
		const tops = () =>
			[...host.querySelectorAll('.opt')].map((el) => el.getBoundingClientRect().top);
		const before = tops();
		await userEvent.click(row('private'));
		await settle();
		expect(height()).toBe(3 * 34);
		await userEvent.click(row('people'));
		await settle();
		expect(height()).toBe(3 * 34 + FIELD);
		expect(tops()).toEqual(before);
		const width = card().getBoundingClientRect().width;
		await userEvent.keyboard('a-long-handle-that-nobody-has-yet');
		expect(offers()).toHaveLength(1);
		expect(height()).toBe(3 * 34 + FIELD);
		expect(card().getBoundingClientRect().width).toBe(width);
		expect(field()!.getBoundingClientRect().right).toBeLessThan(
			card().getBoundingClientRect().right
		);
	});

	it('lists the people who cannot read a private note, without the field', async () => {
		await open(note(FLAGS.private), [mira]);
		expect(height()).toBe(3 * 34 + 30 + 8);
	});

	it('puts the field right under “people”, and the list after it', async () => {
		await open(note(FLAGS.shared), [mira, cara]);
		const people = row('people').getBoundingClientRect();
		const box = field()!.getBoundingClientRect();
		expect(box.top - people.bottom).toBe(4);
		expect(host.querySelector('.person')!.getBoundingClientRect().top).toBe(box.bottom);
		expect(height()).toBe(3 * 34 + 2 * 30 + FIELD);
	});

	it('puts the field under the rows’ glyphs, and each handle and the field’s text under their words', async () => {
		await open(note(FLAGS.shared), [mira]);
		const words = document.createRange();
		words.selectNodeContents(row('people').lastChild!);
		const column = words.getBoundingClientRect().left;
		const inner = (el: Element) => {
			const style = getComputedStyle(el);
			return left(el) + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
		};
		expect(left(host.querySelector('.person .handle')!)).toBe(column);
		expect(inner(field()!)).toBe(column);
		expect(left(field()!)).toBe(left(row('people').querySelector('svg')!));

		await userEvent.click(field()!);
		await userEvent.keyboard('c');
		expect(left(host.querySelector('.offer.author-ink .handle')!)).toBe(column);
		expect(left(offer('look up c').querySelector('.handle')!)).toBe(column);
		const box = host.querySelector('.offers')!.getBoundingClientRect();
		expect([box.left, box.right]).toEqual([left(field()!), field()!.getBoundingClientRect().right]);
	});

	it('shows five readers and half of the sixth, and scrolls the rest', async () => {
		await open(note(FLAGS.shared), crowd(12));
		expect(height()).toBe(3 * 34 + 5.5 * 30 + FIELD);
		expect(area().scrollHeight).toBeGreaterThan(area().clientHeight);
	});

	it('keeps each remove button inside the list, which never scrolls sideways', async () => {
		for (const phone of [false, true]) {
			await open(note(FLAGS.shared), crowd(12), { phone });
			expect(area().scrollWidth).toBe(area().clientWidth);
			const button = host.querySelector('.x')!.getBoundingClientRect();
			expect(button.right).toBeLessThanOrEqual(area().getBoundingClientRect().right);
			close();
		}
	});

	it('is the same on the phone in every state, whatever the list and the field', async () => {
		api.setReaders.mockImplementation(async (_id: string, to: ReadersState) =>
			answered(to, server)
		);
		const sizes: number[] = [];
		for (const list of [[], [mira], crowd(12)]) {
			await open(note(), list, { phone: true });
			sizes.push(height());
			await userEvent.click(row('private'));
			await settle();
			sizes.push(height());
			await userEvent.click(row('people'));
			await settle();
			sizes.push(height());
			await userEvent.keyboard('da');
			expect(offers()).toHaveLength(3);
			sizes.push(height());
			close();
		}
		expect(new Set(sizes).size).toBe(1);
	});

	it('has room for the field and two readers on the phone at every box dial', async () => {
		const root = document.documentElement.style;
		try {
			for (const scale of BOX_DIAL.scales) {
				root.setProperty('--box-scale', scale);
				// what the rule for a coarse pointer computes
				root.setProperty('--tap-target', `max(44px, calc(44px * ${scale}))`);
				await open(note(FLAGS.shared), [mira, cara], { phone: true });
				const last = host.querySelector('.person:last-child')!.getBoundingClientRect();
				// the dial makes fractions, and layout rounds each box to 1/64px
				const fits = last.bottom <= under()!.getBoundingClientRect().bottom + 1 / 32;
				expect({ scale, fits }).toEqual({ scale, fits: true });
				expect(area().scrollHeight).toBeLessThanOrEqual(area().clientHeight + 1);
				close();
			}
		} finally {
			root.removeProperty('--box-scale');
			root.removeProperty('--tap-target');
		}
	});
});

describe('on the phone', () => {
	it('makes every target at least the tap target', async () => {
		await open(note(FLAGS.shared), [mira, cara], { phone: true });
		const tap = 44;
		const check = (targets: HTMLElement[], count: number) => {
			expect(targets).toHaveLength(count);
			for (const el of targets) {
				const box = el.getBoundingClientRect();
				expect(box.height, el.className).toBeGreaterThanOrEqual(tap);
				if (el.classList.contains('x')) expect(box.width).toBeGreaterThanOrEqual(tap);
			}
		};
		check(
			[
				...host.querySelectorAll<HTMLElement>('.opt'),
				...host.querySelectorAll<HTMLElement>('.person'),
				...host.querySelectorAll<HTMLElement>('.x'),
				field()!
			],
			3 + 2 + 2 + 1
		);
		expect(parseFloat(getComputedStyle(field()!).fontSize)).toBeGreaterThanOrEqual(16);
		await userEvent.click(field()!);
		await userEvent.keyboard('da');
		check([...host.querySelectorAll<HTMLElement>('.offer')], 3);
	});

	it('has the order of the desktop, and opens the offers over the list alone', async () => {
		for (const list of [[], crowd(12)]) {
			await open(note(FLAGS.shared), list, { phone: true });
			const people = row('people').getBoundingClientRect().bottom;
			const box = field()!.getBoundingClientRect();
			expect(box.top - people).toBe(4);
			expect(area().getBoundingClientRect().top).toBe(box.bottom);
			close();
		}
		await open(note(FLAGS.shared), crowd(12), { phone: true });
		expect(area().scrollHeight).toBeGreaterThan(area().clientHeight);
		await userEvent.click(field()!);
		await userEvent.keyboard('da');
		expect(offers()).toHaveLength(3);
		const offered = host.querySelector('.offers')!.getBoundingClientRect();
		expect(offered.top).toBeGreaterThan(field()!.getBoundingClientRect().bottom);
		expect(offered.bottom).toBeLessThanOrEqual(under()!.getBoundingClientRect().bottom);
		expect(marked()).toBe('dana');
	});
});

describe('matchHandles', () => {
	const known = [dev, mira, cara, dana, dan];
	const skip = (p: Person) => p.id === ME;
	const handles = (found: Person[]) => found.map((p) => p.handle);
	const found = (typed: string, pass = skip) => handles(matchHandles(known, typed, pass));

	it('finds the known handles that start with the typed text, in their order', () => {
		expect(found('m')).toEqual(['mira']);
		expect(found('da')).toEqual(['dana', 'dan']);
		expect(found('x')).toEqual([]);
		expect(found('')).toEqual([]);
	});

	it('puts a handle that is all of the typed text before a longer one', () => {
		expect(found('dan')).toEqual(['dan', 'dana']);
		expect(found('dana')).toEqual(['dana']);
	});

	it('passes over the people it is told to skip', () => {
		expect(found('d')).toEqual(['dana', 'dan']);
		expect(found('de')).toEqual([]);
		expect(found('d', (p) => skip(p) || p === dana)).toEqual(['dan']);
	});

	it('ignores the case of a stored handle', () => {
		expect(matchHandles([{ id: 'u', handle: 'Mira', hue: null }], 'mi', skip)).toHaveLength(1);
	});

	it('finds four at most, and a handle that is all of the typed text is one of them', () => {
		const many = [...crowd(12), { id: 'u-r', handle: 'reader', hue: null }];
		const got = handles(matchHandles(many, 'reader', skip));
		expect(got).toHaveLength(4);
		expect(got[0]).toBe('reader');
	});
});

describe('typedHandle', () => {
	it('keeps what a handle can have, in lower case', () => {
		expect(typedHandle('@Mira Lee_2-b')).toBe('miralee2-b');
	});
});
