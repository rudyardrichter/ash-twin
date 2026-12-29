import type { ReadersState } from '$lib/api/client';
import type { NavAction } from './surfaces/rail.svelte';

export type Part = string | { icon: NavAction } | { lock: ReadersState } | { key: string };

export type Row = readonly [what: string, how: string | readonly Part[]];

export interface Topic {
	name: string;
	/** The first column is keys to press. */
	keys?: true;
	rows: readonly Row[];
}

export interface Setup {
	vim: boolean;
	strip: boolean;
	mac: boolean;
}

const icon = (name: NavAction): Part => ({ icon: name });
const lock = (state: ReadersState): Part => ({ lock: state });
const key = (k: string): Part => ({ key: k });

function say(text: TemplateStringsArray, ...parts: (Part | Part[])[]): Part[] {
	return text.flatMap((s, i) => [s, ...[parts[i] ?? []].flat()]);
}

const SHARING: Topic = {
	name: 'sharing',
	rows: [
		[
			'Who can see a new note',
			'A new note is public. Other people who use Ash Twin can open it if they link to its title, try to make a note with the same title, or follow a link to or from a note they can read.'
		],
		[
			'Make a note private',
			say`Click the small open lock ${lock('public')} above the right side of the text. Then pick "private" ${lock('private')}. Only you can open it.`
		],
		[
			'Share a note with certain people',
			say`Click the same lock and pick "people" ${lock('shared')}. Type a person's username and press Enter. Click the × next to a name to remove that person. An encrypted note cannot be shared.`
		],
		[
			'What other people can do',
			'Anyone who can open your note can change its text and tags. Only you can rename it, delete it or choose who reads it.'
		],
		[
			'Send someone a link to a note',
			'Press Esc if you are typing. Then click the note\'s title and pick "copy link". The link works for a person you chose under "people", or one who has opened the note before. Other people see "note not found".'
		],
		[
			'Read what other people wrote',
			'Link to a title in one of your notes. If someone has a public note with that title, your link opens it.'
		],
		[
			'See who wrote a note',
			'The name above the right side of the text is the last person who changed it. Rest the pointer on the date or time beside the name to see who started it, and when.'
		]
	]
};

function mouseTopics({ strip, mac }: Setup): Topic[] {
	const mod = mac ? '⌘' : 'Ctrl+';
	const side = strip ? 'along the top of the window' : 'at the left edge of the window';
	const all: Part[] = strip ? say`Click "all" ` : say`Click the open book ${icon('all')} `;
	const find: Part[] = strip
		? say`Click "Search" ${icon('search')} `
		: say`Click the telescope ${icon('search')} `;
	return [
		{
			name: 'start here',
			rows: [
				[
					'What Ash Twin is',
					'A place to write notes and link them to each other. Other people write here too, and a link can lead from your note to one of theirs.'
				],
				[
					'Write a new note',
					say`Click the pencil ${icon('new note')} ${side}. Type a title, press Enter, and write.`
				],
				['Change a note', 'Click the words you want to change, and type.'],
				['Save a note', 'You do not need to. Ash Twin saves everything as you type.'],
				['See all your notes', say`${all}${side}. The newest is first. Click a note to open it.`],
				[
					'Close a note',
					'Click the × in its top right corner. This does not delete it. To close a note and every note to its right, press Esc, right-click its text and pick "close pane and all right".'
				],
				[
					'Change the text size, the fonts or the colors',
					say`Click the sliders ${icon('settings')} in the ${strip ? 'top right' : 'bottom left'} corner to open settings.`
				],
				[
					'Report a problem',
					say`Click the bug ${icon('report')} near the ${strip ? 'top right' : 'bottom left'} corner, or press ${key(`${mod}.`)} if a menu is open. Then click where the problem is and describe what happened.`
				]
			]
		},
		{
			name: 'writing',
			rows: [
				[
					'Make a list',
					say`Start a line with ${key('-')} and a space. Enter starts the next item. Tab moves an item under the one above it, and Shift+Tab moves it back.`
				],
				[
					'Make a to-do list',
					say`Start a line with ${key('[]')} and a space. When you finish typing, press Esc. Then click a box to check it off.`
				],
				[
					'Make text bold, or make a heading',
					'Click the text, select some words, right-click them and pick a button. The same buttons are at the bottom of the note as you type, unless Format bar is off in settings.'
				],
				[
					'Undo a mistake',
					say`Press ${key(`${mod}Z`)}. To bring the change back, press ${key(mac ? '⌘⇧Z' : 'Ctrl+Y')}.`
				],
				[
					'Move, copy or cross out a line',
					'Press Esc to stop typing, then right-click the line. The menu that opens can also turn the line into a note of its own.'
				],
				[
					'Hide part of a list',
					'Click the small number after an item. It hides the items under that one. Click it again to show them.'
				],
				[
					'Add a picture',
					'Copy a picture and paste it where you are typing, or drag a picture file onto the note.'
				],
				[
					'Rename, copy or delete a note',
					'Press Esc if you are typing. Then click the title at the top of the note, and a menu opens. Pick "rename" to change the title. To delete the note, click "delete" two times. A deleted note does not come back.'
				]
			]
		},
		{
			name: 'links and tags',
			rows: [
				[
					'Link to another note',
					say`Where you are typing, type ${key('[[')} and the start of the other note's title. Pick the title from the list that opens.`
				],
				[
					'Open a link',
					'Press Esc if you are typing, then click the link. The note opens to the right. Hold Shift as you click to close the other notes on the right first.'
				],
				[
					'What the link colors mean',
					'A green line under a link: your own note. Another color: a note by someone else, in the color they chose. Orange with a dotted line: no note has that title yet, so a click does nothing.'
				],
				[
					'See which notes link to this one',
					'Look at the bottom of the note, under "backlinks". Click a title there to open that note. If you do not see "backlinks", no note links here.'
				],
				[
					'What a tag is',
					'A label for notes about the same thing, such as "recipes". Tags are at the top of a note, above the text.'
				],
				[
					'Add a tag',
					'Above the text is a line with a date or time at its right end. Move the pointer to that line and click the small + at its left. Type a word and press Enter.'
				],
				['See every note with a tag', 'Click the tag.'],
				[
					'Change or remove a tag',
					'Right-click the tag, change its text, and press Enter. To remove the tag, delete all of its text.'
				]
			]
		},
		{
			name: 'finding notes',
			rows: [
				[
					'Find a note by its title',
					say`${find}${side} and type part of the title. Click the note in the list below.`
				],
				[
					'Find a word inside your notes',
					say`${find}and type the word. Then pick "search all notes" at the end of the list. A list of the notes that have the word opens.`
				],
				[
					'Search for something else',
					say`Click the line at the very top of a list of notes, after the ${key('/')}. Type new words and press Enter.`
				],
				[
					'Find notes by tag',
					say`On that same line, type ${key('tag:recipes')} to see the notes tagged "recipes". ${key('tag:-')} shows the notes with no tags.`
				],
				[
					'Keep a search to use again',
					say`Click the pin ${icon('pin')} at the top of the list. The search gets its own button ${side}. Click the pin again to remove it.`
				],
				[
					'Get back to a note that moved aside',
					'When the open notes do not all fit, some become narrow tabs at the sides. Click a tab to bring its note back.'
				]
			]
		},
		SHARING,
		{
			name: 'shortcuts',
			keys: true,
			rows: [
				mac
					? ['⌘K', 'Find a note, or start a new one. ⌘ is the Command key']
					: ['Ctrl+K / Ctrl+F', 'Find a note, or start a new one'],
				[`${mod},`, 'Open settings'],
				['?', 'Open or close this help, when you are not typing in a note'],
				['Esc', 'Stop typing in a note, or close a menu'],
				['Enter', 'After Esc, go back to where you were typing'],
				[`${mod}B / ${mod}I`, 'Make the selected words bold / italic'],
				[
					mac ? '⌘⇧K' : 'Ctrl+Shift+K',
					'Link the selected words to a web page. Type or paste its address, then press Enter'
				],
				[
					`${mod}A`,
					'Select the paragraph you are typing in. Press it again to select the whole note'
				]
			]
		}
	];
}

function vimTopics({ strip, mac }: Setup): Topic[] {
	const palette = say`${key('Ctrl+F')} or ${key(mac ? '⌘K' : 'Ctrl+K')}`;
	return [
		{
			name: 'start here',
			rows: [
				[
					'What Vim keys are',
					say`Each key is a command, so you can do most things without a mouse. To turn this off, click the sliders ${icon('settings')}, then Editing, and set Vim keys to Off.`
				],
				[
					'Write a new note',
					say`Press ${palette}, type a title, pick "create" and press Enter. Then press ${key('i')} and write.`
				],
				[
					'Find a note',
					say`Press ${palette} and type part of its title. Go to it with the arrow keys and press Enter. If no note matches, Enter makes a new one.`
				],
				[
					'Change a note',
					say`Go to a line with ${key('j')} and ${key('k')}. Press ${key('i')} and type. Press Esc two times when you finish.`
				],
				[
					'Save a note',
					say`You do not need to. Ash Twin saves everything as you type. Do not type ${key(':q')}, because ${key('q')} closes the note.`
				],
				['Leave a menu', say`Press Esc or ${key('Ctrl+C')}.`],
				[
					'Use the buttons without a mouse',
					say`Press ${key('`')} to go to the buttons ${strip ? 'along the top' : 'at the left edge'} of the window. ${key('j')} and ${key('k')} go from one to the next, and Enter presses one.`
				],
				[
					'Change the fonts, the text size or the colors',
					say`Press ${key(',')} (the comma key) to open settings.`
				]
			]
		},
		{
			name: 'moving around',
			keys: true,
			rows: [
				['j / k', 'Down / up one line. The next key you press acts on the shaded line'],
				['h / l', 'To the note on the left / right. They do not move by letter'],
				[
					'w / b',
					'Next / previous list item at this level or further out. They do not move by word'
				],
				['e', 'The last item under this one. If there is none, the last item under the next one'],
				[
					'%',
					'The same as e. If nothing is under an item, up to the item it is under. In other places, down one line'
				],
				['gg / G / M', 'First line / last line / the line in the middle of the screen'],
				['Ctrl+D / Ctrl+U', 'Half a screen down / up'],
				['5j', 'Type a number first to repeat a key. 5j goes down 5 lines, and 3dd cuts 3']
			]
		},
		{
			name: 'changing lines',
			keys: true,
			rows: [
				['dd / yy / p', 'Cut / copy / paste the line. Hidden items under a list item go with it'],
				['d + move', 'Cut from here to where the second key goes: dj, dG, d%'],
				['>> / <<', 'Move a list item in / out one level, with the items under it'],
				['. / u / Ctrl+R', 'Repeat / undo / redo the last change'],
				['x', 'Check off a to-do, or cross out any other line. It does not delete a letter'],
				[';n', 'Turn the line into a note of its own. The line becomes a link to it']
			]
		},
		{
			name: 'typing',
			keys: true,
			rows: [
				['i / A', 'Type at the start / end of the line. Press Esc two times when you finish'],
				['o / O', 'Add a line below / above, and type'],
				['cc', 'Clear the line, and type'],
				[
					'INSERT, NORMAL',
					'The word in the bottom right corner says what keys do. In INSERT you type. In NORMAL the keys of vim move by word and letter: w, b, ciw. H and L go to the start and end of the line'
				],
				['Esc', 'From INSERT, go to NORMAL. From NORMAL, stop editing and go back to whole lines'],
				[
					'- / - [ ] / #',
					'In INSERT, start a line with one of these and a space to make a list / a to-do / a heading'
				],
				['*a* / **a**', 'In INSERT, put stars around words to make them italic / bold'],
				[
					'[[',
					'In INSERT, link to another note. Type part of its title. Ctrl+J and Ctrl+K go through the titles, and Enter picks one'
				]
			]
		},
		{
			name: 'links and lists',
			keys: true,
			rows: [
				['Enter', 'Open the link on this line'],
				['Shift+Enter', 'Open the link, and close the other notes on the right first'],
				['n / N', 'Go to the next / previous link'],
				['f', 'Show a letter on every link. Type the letter to open that link'],
				[
					'Space or Tab',
					'Hide or show the items under this one. If there are none, hide this item and the ones beside it'
				],
				['Shift+Space', 'The same, with every item further in'],
				['Shift+Tab', 'Hide or show the items under every item in the note'],
				[
					'backlinks',
					'The notes that link to this one, at the bottom of the note. n, N and f work there too'
				]
			]
		},
		{
			name: 'notes and tags',
			keys: true,
			rows: [
				['q', 'Close this note. This does not delete it'],
				['D', 'Close this note and every note to its right'],
				['H / L', 'Move this note one place left / right. 3L moves it three places'],
				[
					'm',
					'Open the menu of the note: rename, copy or delete. To delete the note, go down to "delete" with j and press Enter two times'
				],
				[
					't',
					'Go to the tags, which are labels above the text. Then a adds one, i changes one, x removes one, and Enter lists the notes that have it'
				],
				[
					`${mac ? '⌘' : 'Ctrl+'}.`,
					'Report a problem. Click where the problem is and describe what happened'
				],
				[
					'a picture',
					'Copy a picture and paste it as you type, or drag a picture file onto the note'
				]
			]
		},
		{
			name: 'searching',
			keys: true,
			rows: [
				['/', 'Find words inside your notes. Press Enter with nothing typed to list every note'],
				['tag:recipes', 'Type this in a search to see the notes tagged "recipes"'],
				['tag:-', 'Type this in a search to see the notes with no tags'],
				['k, then i', 'From the first note in a list, go up to the search and change it'],
				[
					'the pin',
					say`Click the pin ${icon('pin')} at the top of a list. The search gets its own button beside the others`
				]
			]
		},
		SHARING
	];
}

export function topicsFor(setup: Setup): readonly Topic[] {
	return setup.vim ? vimTopics(setup) : mouseTopics(setup);
}

/** A search pane comes before editing, since its top line is a field too. */
export function firstTopic(vim: boolean, editing: boolean, pane: 'note' | 'query' | undefined) {
	if (pane === 'query') return vim ? 'searching' : 'finding notes';
	if (editing) return vim ? 'typing' : 'writing';
	if (pane === 'note' && vim) return 'moving around';
	return 'start here';
}

const FILLER = new Set(
	'a an and can do does for from how i in is it make my of on or the this to what where with'.split(
		' '
	)
);

/** The help has one word for each thing. These are other words for it. */
const SAME: Record<string, string> = {
	checkbox: 'to-do',
	create: 'new',
	dark: 'color',
	edit: 'change',
	escape: 'esc',
	image: 'picture',
	photo: 'picture',
	remove: 'delete',
	theme: 'color',
	todo: 'to-do'
};

export function askedWords(q: string): string[] {
	const all = q.trim().toLowerCase();
	// one letter alone can be a key, such as i
	if (all.length === 1) return [all];
	return all
		.split(/\s+/)
		.map((w) => w.replace(/(^|\w)(?:['’]s)?[?!.,]*$/, '$1'))
		.filter((w) => w && !FILLER.has(w))
		.map((w) => w.replace(/([a-z]{2}[^\Ws])s$/, '$1'))
		.map((w) => SAME[w] ?? w);
}

const textOf = (p: Part) => (typeof p === 'string' ? p : 'key' in p ? p.key : '');

export interface Hit {
	topic: Topic;
	row: Row;
}

/** The rows with the most of the words. With none, the topics that a word names. */
export function search(topics: readonly Topic[], words: readonly string[]): Hit[] {
	const has = (s: string) => words.filter((w) => s.toLowerCase().includes(w)).length;
	const all = topics.flatMap((topic) =>
		topic.rows.map((row) => ({ topic, row, n: has(row.flat().map(textOf).join('')) }))
	);
	const most = Math.max(...all.map((h) => h.n));
	return most
		? all.filter((h) => h.n === most).sort((a, b) => has(b.row[0]) - has(a.row[0]))
		: all.filter((h) => has(h.topic.name));
}

/** Every second piece is a match. */
export function cut(s: string, words: readonly string[]): string[] {
	if (!words.length) return [s];
	const any = [...words]
		.sort((a, b) => b.length - a.length)
		.map((w) => w.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
	return s.split(new RegExp(`(${any.join('|')})`, 'i'));
}
