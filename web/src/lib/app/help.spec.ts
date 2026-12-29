import { describe, expect, it } from 'vitest';

import { askedWords, cut, firstTopic, search, topicsFor, type Setup, type Topic } from './help';

const flags = [false, true];
const SETUPS: Setup[] = flags.flatMap((vim) =>
	flags.flatMap((strip) => flags.map((mac) => ({ vim, strip, mac })))
);
const named = (s: Setup) =>
	[s.vim ? 'vim' : 'mouse', s.strip ? 'strip' : 'rail', s.mac ? 'mac' : 'pc'].join(' ');
const each = SETUPS.map((s) => [named(s), topicsFor(s)] as const);
const mouse = topicsFor({ vim: false, strip: false, mac: true });
const vim = topicsFor({ vim: true, strip: false, mac: true });

const words = (t: Topic) =>
	t.rows.map((r) =>
		r
			.flat()
			.map((p) => (typeof p === 'string' ? p : 'key' in p ? p.key : ''))
			.join('')
	);
const find = (topics: readonly Topic[], q: string) =>
	search(topics, askedWords(q)).map((h) => h.row[0]);

describe('the topics', () => {
	it.each(each)('%s: each has 3 to 8 rows, and names and rows are unique', (_, topics) => {
		for (const t of topics) {
			expect(t.rows.length, t.name).toBeGreaterThanOrEqual(3);
			expect(t.rows.length, t.name).toBeLessThanOrEqual(8);
			expect(new Set(t.rows.map(([k]) => k)).size, t.name).toBe(t.rows.length);
		}
		expect(new Set(topics.map((t) => t.name)).size).toBe(topics.length);
	});

	it.each(each)('%s: uses no word that only a maker of the app would know', (_, topics) => {
		const jargon =
			/\b(panes?|quer(y|ies)|markdown|bullets?|folds?|modal|buffer|nav|rail|palette)\b/i;
		for (const row of topics.flatMap(words)) {
			expect(row.replace('"close pane and all right"', '')).not.toMatch(jargon);
		}
	});

	it('names only the keys that the computer has', () => {
		for (const s of SETUPS) {
			const text = topicsFor(s).flatMap(words).join('\n');
			if (s.mac) expect(text, named(s)).toContain('⌘');
			else expect(text, named(s)).not.toMatch(/[⌘⇧⌥⌃]/);
		}
	});

	it('says where the buttons are in each kind of navigation', () => {
		for (const s of SETUPS) {
			const text = topicsFor(s).flatMap(words).join('\n');
			expect(text.includes('at the left edge'), named(s)).toBe(!s.strip);
			expect(text.includes('along the top'), named(s)).toBe(s.strip);
		}
	});
});

describe('the topic a card opens on', () => {
	it.each([
		[false, false, undefined, 'start here'],
		[false, false, 'note', 'start here'],
		[false, true, 'note', 'writing'],
		[false, false, 'query', 'finding notes'],
		[false, true, 'query', 'finding notes'],
		[true, false, undefined, 'start here'],
		[true, false, 'note', 'moving around'],
		[true, true, 'note', 'typing'],
		[true, false, 'query', 'searching'],
		[true, true, 'query', 'searching']
	] as const)('vim %s, editing %s, pane %s: %s', (vimOn, editing, pane, topic) => {
		expect(firstTopic(vimOn, editing, pane)).toBe(topic);
		expect((vimOn ? vim : mouse).map((t) => t.name)).toContain(topic);
	});
});

describe('the search', () => {
	it.each([
		['how do I delete a note?', 'Rename, copy or delete a note'],
		['share', 'Share a note with certain people'],
		['Make a LIST', 'Make a list'],
		['where is the text size', 'Change the text size, the fonts or the colors'],
		['undo', 'Undo a mistake'],
		['how do I create a new note?', 'Write a new note'],
		['make a new note', 'Write a new note'],
		['edit a note', 'Change a note'],
		['remove a note', 'Rename, copy or delete a note'],
		['delete notes', 'Rename, copy or delete a note'],
		['change the title', 'Rename, copy or delete a note'],
		["what's a tag?", 'What a tag is'],
		['who can see my notes?', 'Who can see a new note'],
		['add a photo', 'Add a picture'],
		['checkbox', 'Make a to-do list'],
		['undo,', 'Undo a mistake'],
		['dark mode', 'Change the text size, the fonts or the colors'],
		['settings', 'Change the text size, the fonts or the colors'],
		['report a bug', 'Report a problem']
	])('answers "%s" first with "%s"', (q, what) => {
		expect(find(mouse, q)[0]).toBe(what);
	});

	it('finds a row by what is typed or pressed in it', () => {
		expect(find(mouse, '[[')).toEqual(['Link to another note']);
		expect(find(vim, 'ctrl+d')).toEqual(['Ctrl+D / Ctrl+U']);
	});

	it.each([
		['italic', '*a* / **a**'],
		['heading', '- / - [ ] / #'],
		['backlinks', 'backlinks'],
		['create a note', 'Write a new note']
	])('answers "%s" first with "%s" with vim on', (q, what) => {
		expect(find(vim, q)[0]).toBe(what);
	});

	it('leaves out a word that no row has, and finds nothing with no other', () => {
		expect(find(mouse, 'delete teleport')).toEqual(find(mouse, 'delete'));
		expect(find(mouse, 'teleport')).toEqual([]);
		expect(find(mouse, '   ')).toEqual([]);
		expect(find(mouse, 'how do I')).toEqual([]);
	});

	it('shows a topic by its name when no row has the word', () => {
		expect(new Set(search(mouse, askedWords('shortcuts')).map((h) => h.topic.name))).toEqual(
			new Set(['shortcuts'])
		);
	});

	it('keeps one letter that is alone, because it can be a key', () => {
		expect(askedWords('i')).toEqual(['i']);
		expect(askedWords('how')).toEqual([]);
		expect(askedWords('how do i')).toEqual([]);
		expect(askedWords('what does this')).toEqual([]);
	});

	it('cuts a string around each match of each word', () => {
		expect(cut('Add a Tag', ['tag'])).toEqual(['Add a ', 'Tag', '']);
		expect(cut('tag a note', ['note', 'tag'])).toEqual(['', 'tag', ' a ', 'note', '']);
		expect(cut('type [[ here', ['[['])).toEqual(['type ', '[[', ' here']);
		expect(cut('pin', ['tag'])).toEqual(['pin']);
		expect(cut('pin', [])).toEqual(['pin']);
	});
});
