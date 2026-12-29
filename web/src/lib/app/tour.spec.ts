import { describe, expect, it } from 'vitest';

import { parseBlocks } from '$lib/notes/md';

import {
	codeSpans,
	HELP,
	HINTS,
	itemsOf,
	listHolding,
	SEEDED,
	todosOf,
	walkEnd,
	welcomeTitles
} from './tour.svelte';

/** The server's WELCOME_BODY, which server/tests/prefs.rs checks in full. */
const WELCOME =
	"[[Ash Twin]] works a little differently from a normal notes or wiki app. You may create notes freely, link them to each other, and search your notes. To begin, you can only read your own notes. As you connect pages with links (using brackets `[[...]]`), you may end up creating a connection to another person's page, if it already exists! That link gives you access to view and edit their page. The goal of Ash Twin is to facilitate a shared experience of discovery as everyone adds and connects their notes together.\n" +
	'\n' +
	'To familiarize yourself with the app, try out these actions.\n' +
	'\n' +
	'- [ ] Click inside the note and type something. It saves by itself.\n' +
	'- [ ] Press ⌘K (Ctrl+K on Windows and Linux), type a title, and press enter to create.\n' +
	'- [ ] Back on this note, type `[[` and type the title of the new note to link to it.\n' +
	'- [ ] Click that link, and the note opens in a pane to the right.\n' +
	'- [ ] Press ⌘K (Ctrl+K on Windows and Linux) and type part of a title to find a note again.\n' +
	'- [ ] Press ? on desktop to see available keyboard shortcuts.\n' +
	'\n' +
	"If you find bugs or there's any features you'd like to request, add them to [[Ash Twin feedback]]!\n";

describe('todosOf', () => {
	it('reads one item per hint from the welcome note, in order', () => {
		const todos = todosOf(WELCOME);
		expect(todos).toHaveLength(HINTS.length);
		expect(todos.map((t) => t.line)).toEqual([4, 5, 6, 7, 8, 9]);
		expect(todos.every((t) => !t.done)).toBe(true);
		expect(todos[5]!.text).toBe('Press ? on desktop to see available keyboard shortcuts.');
	});

	it('reads a ticked box, and an edited item 1, by position', () => {
		const body = WELCOME.replace('- [ ] Click inside the note and type something.', '- [x] hello');
		const [first] = todosOf(body);
		expect(first).toMatchObject({ line: 4, done: true });
		expect(first!.text).toMatch(/^hello/);
	});
});

describe('itemsOf', () => {
	it('finds all six in the body onboarding writes', () => {
		expect(itemsOf(WELCOME).map((it) => it?.line)).toEqual([4, 5, 6, 7, 8, 9]);
		expect(itemsOf(WELCOME).map((it) => it?.text)).toEqual(SEEDED);
	});

	it('still finds item 6 in a note onboarded with its old text', () => {
		const old = WELCOME.replace('see available keyboard shortcuts.', 'see every key.');
		expect(itemsOf(old).map((it) => it?.line)).toEqual([4, 5, 6, 7, 8, 9]);
		expect(itemsOf(old)[HELP]?.text).toBe('Press ? on desktop to see every key.');
	});

	it('still finds item 3 in a note onboarded with its old text, past a heading above it', () => {
		const old = WELCOME.replace('and type the title', 'and pick type the title');
		expect(itemsOf(old).map((it) => it?.line)).toEqual([4, 5, 6, 7, 8, 9]);
		const split = old.replace('create.\n', 'create.\n\n## mine\n\n');
		expect(itemsOf(split).map((it) => it?.line)).toEqual([4, 5, 9, 10, 11, 12]);
	});

	it('still finds items 2 and 5 in a note onboarded with their old text', () => {
		const old = WELCOME.replaceAll(' (Ctrl+K on Windows and Linux)', '');
		expect(itemsOf(old).map((it) => it?.line)).toEqual([4, 5, 6, 7, 8, 9]);
	});

	it('finds items by their text, past todos the user added', () => {
		const body = WELCOME.replace('itself.\n', 'itself.\n- [ ] mine\n- [ ] \n');
		expect(itemsOf(body).map((it) => it?.line)).toEqual([4, 7, 8, 9, 10, 11]);
	});

	it('finds item 1 by its text under a todo added above it', () => {
		const above = (todo: string) => WELCOME.replace('- [ ] Click', `${todo}\n- [ ] Click`);
		expect(itemsOf(above('- [ ] mine'))[0]?.line).toBe(5);
		expect(itemsOf(above('- [ ] '))[0]?.line).toBe(5);
	});

	it('finds a rewritten item 1 as the first todo with text in item 2’s list', () => {
		const body = WELCOME.replace(SEEDED[0]!, 'my own words\n- [ ] ');
		expect(itemsOf(body)[0]).toMatchObject({ line: 4, text: 'my own words' });
		const more = WELCOME.replace(SEEDED[0]!, 'my own words\n- [ ] x');
		expect(itemsOf(more)[0]).toMatchObject({ line: 4, text: 'my own words' });
	});

	it('finds item 3 with a link typed into its line, by its place after item 2', () => {
		const body = WELCOME.replace(SEEDED[2]!, SEEDED[2]! + ' [[Gar');
		expect(itemsOf(body).map((it) => it?.line)).toEqual([4, 5, 6, 7, 8, 9]);
		const box = WELCOME.replace(SEEDED[2]!, 'to [[Garden]]\n- [ ] y');
		expect(itemsOf(box)[2]).toMatchObject({ line: 6, text: 'to [[Garden]]' });
	});

	it('finds item 3 typed into past a todo the user wrote above it', () => {
		const into = SEEDED[2]!.replace('to link to it', 'to link to [[Garden]] it');
		const body = WELCOME.replace(SEEDED[1]!, SEEDED[1]! + '\n- [ ] mine').replace(SEEDED[2]!, into);
		expect(itemsOf(body)[2]).toMatchObject({ line: 7, text: into });
		const both = WELCOME.replace(SEEDED[1]!, SEEDED[1]! + ' hi').replace(SEEDED[2]!, into);
		expect(itemsOf(both)[2]).toMatchObject({ line: 6, text: into });
	});

	it("doesn't find an item 1 outside item 2’s list", () => {
		const body = WELCOME.replace(SEEDED[0]!, 'mine\n\npara\n');
		expect(itemsOf(body)[0]).toBeNull();
	});

	it('loses an item whose text changed', () => {
		const body = WELCOME.replace('Click that link', 'Click a link');
		expect(itemsOf(body)[3]).toBeNull();
	});
});

describe('codeSpans', () => {
	it('sets the backticked part apart', () => {
		expect(codeSpans('type `[[` and pick')).toEqual([
			{ code: false, text: 'type ' },
			{ code: true, text: '[[' },
			{ code: false, text: ' and pick' }
		]);
	});
});

describe('walkEnd and listHolding', () => {
	it('puts the fleuron under the list that holds the last item', () => {
		const end = walkEnd(WELCOME);
		expect(end).toBe(9);
		const blocks = parseBlocks(WELCOME);
		const at = listHolding(blocks, end!);
		expect(blocks[at]?.kind).toBe('list');
		expect(listHolding(blocks, 0)).toBe(-1);
		expect(listHolding(blocks, 11)).toBe(-1);
	});

	it('has no end on a note without todos', () => {
		expect(walkEnd('just text\n')).toBeNull();
	});
});

describe('welcomeTitles', () => {
	it('tries the plain title first, then the suffixed ones', () => {
		const t = welcomeTitles('ada');
		expect(t[0]).toBe('Welcome, @ada!');
		expect(t[1]).toBe('Welcome, @ada! · 2');
		expect(t).toHaveLength(9);
	});
});
