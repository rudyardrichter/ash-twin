import '$lib/styles/tokens.css';
import '$lib/styles/kp.css';

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prefs, type BreaksPref, type JustifyPref } from '$lib/app/prefs.svelte';
import { app, type NotePaneState } from '$lib/app/state.svelte';
import NotePane from '$lib/components/NotePane.svelte';
import Md, { chrome as phoneChrome } from '$lib/mobile/Md.svelte';

import { cursorTargets, parseBlocks } from './md';
import { saves } from './saves';
import {
	drawnOffset,
	lineSpan,
	segmentsText,
	sourceEnd,
	sourceStart,
	type Segment
} from './segments';
import { notes } from './store.svelte';
import {
	drawnText,
	isJustified,
	renderedPoint,
	renderedPrefix,
	selectionSource,
	stopMap,
	textRange,
	type DrawnStop,
	type StopOf
} from './tap-prefix';
import type { Note } from './types';

vi.mock('$lib/notes/docs-chunk', async (importOriginal) => ({
	...(await importOriginal<typeof import('$lib/notes/docs-chunk')>()),
	acquireDoc: () => ({ live: null, whenReady: new Promise<never>(() => {}), release: () => {} }),
	docSynced: () => false,
	spliceBody: () => false
}));

const IMAGE = `![a pier](${'0123456789abcdef'.repeat(2)}-4x2.png)`;

const PROSE = [
	'# A heading with **bold**, [[Title]] and a footnote[^1]',
	'',
	'A justified paragraph that runs over several source lines, with *italic*,',
	'~~strike~~, a `code  span`, **nested *marks* in bold**, [[Old pier]] and',
	'[[Rush hour|an alias]], a [markdown link](https://example.com/a), a bare',
	'https://example.com/path/to/a/page. A footnote[^1] and a #tag, an escaped',
	'\\*star\\*, an entity &amp; and two  spaces, then a hard break  ',
	'after it, and a [[ spaced ]] title with [[Blank| ]] alias, **nested _marks_ in',
	'bold**, ***both***, and a non\u00a0breaking space.',
	'',
	'## Second heading',
	'',
	'A short paragraph.'
].join('\n');

const LISTS = [
	'- a bulleted item with **bold** and [[Title|alias]]',
	'- second item',
	'  - a nested item, which runs long enough to set over more than one line here',
	'    - deeper still',
	'- [ ] a task with `code` and *em*',
	'- [x] xylophone, done',
	'- [ ]',
	'',
	'1. a numbered item',
	'2. a second numbered item',
	'   with no continuation',
	'',
	'> a quote of',
	'> several lines with *em* and',
	'>',
	'>   a gap before this line',
	'',
	'A paragraph after the quote.'
].join('\n');

const BLOCKS = [
	IMAGE,
	'',
	'```js',
	'const a = 1;',
	'  indented()',
	'```',
	'',
	'| Head | Other `x` |',
	'|---|:-:|',
	'| cell `x` | [[Title]] |',
	'| - | 12 | extra |',
	'|  | **b** |',
	'',
	'---',
	'',
	'[^1]: the footnote with **bold** text',
	'[^long]: another note',
	'',
	'The last paragraph.',
	'',
	'---'
].join('\n');

const BODIES = { prose: PROSE, lists: LISTS, blocks: BLOCKS };

const SETTINGS: [JustifyPref, BreaksPref][] = [
	['off', 'on'],
	['off', 'off'],
	['kp', 'on'],
	['kp', 'off'],
	['kp-hyphen', 'off']
];

type Chrome = (n: HTMLElement) => boolean;

const deskChrome: Chrome = (n) => n.classList.contains('cb') || n.classList.contains('fnlabel');

let host: HTMLElement;
let comp: ReturnType<typeof mount> | null = null;
let n = 0;

function desktop(body: string): { stops: DrawnStop[]; stopOf: StopOf } {
	const note: Note = {
		id: `seg-${++n}`,
		title: 'segments',
		body,
		tags: [],
		created_at: '2026-01-01T12:00:00Z',
		updated_at: '2026-01-01T12:00:00Z'
	};
	notes.all = [note];
	app.panes = [{ type: 'note', id: note.id, cur: 0, closed: [] }];
	app.focus = 0;
	comp = mount(NotePane, {
		target: host,
		props: { pane: app.panes[0] as NotePaneState, width: 420 }
	});
	flushSync();
	const targets = cursorTargets(parseBlocks(body), () => false);
	const of = (el: HTMLElement): DrawnStop => {
		const t = targets[Number(el.dataset.stop)]!;
		return { el, line: t.line, lend: t.lend };
	};
	const stops = [...host.querySelectorAll<HTMLElement>('.body [data-stop]')].map(of);
	const stopOf: StopOf = (node) => {
		const el = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
			'[data-stop]'
		);
		return el ? of(el) : null;
	};
	return { stops, stopOf };
}

function phone(body: string): { stops: DrawnStop[]; stopOf: StopOf } {
	comp = mount(Md, { target: host, props: { id: `seg-${++n}`, body, onlink: () => {} } });
	flushSync();
	const of = (el: HTMLElement): DrawnStop => {
		const line = Number(el.dataset.line);
		return { el, line, lend: el.dataset.lend ? Number(el.dataset.lend) : line };
	};
	const stops = [...host.querySelectorAll<HTMLElement>('[data-line]')].map(of);
	const stopOf: StopOf = (node) => {
		const el = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
			'[data-line]'
		);
		return el ? of(el) : null;
	};
	return { stops, stopOf };
}

const SURFACES = { desktop: [desktop, deskChrome], phone: [phone, phoneChrome] } as const;

beforeEach(() => {
	prefs.set('vim', 'off');
	notes.update = async (id, patch) => ({ ...notes.all.find((x) => x.id === id)!, ...patch });
	saves.drain = () => Promise.resolve();
	host = document.createElement('div');
	host.style.width = '420px';
	document.body.append(host);
});

afterEach(() => {
	if (comp) void unmount(comp);
	comp = null;
	host.remove();
	prefs.set('justify', 'off');
	prefs.set('breaks', 'on');
});

const inRef = (segs: Segment[], k: number) =>
	segs.some((g) => g.n !== g.sn && g.n > 1 && k > g.r && k < g.r + g.n);

/** Each stop draws its segments' text, and every drawn offset outside a
    footnote reference goes to source and back to a DOM point before it. */
function checkStops(body: string, stops: DrawnStop[], chrome: Chrome) {
	for (const stop of stops) {
		const span = lineSpan(body, stop.line, stop.lend);
		const { segs, exact } = stopMap(stop, body, chrome);
		const drawn = drawnText(stop.el, chrome).replace(/[^\S\u00a0]/g, ' ');
		expect(segmentsText(body, segs), `line ${stop.line}`).toBe(drawn);
		expect(exact).toBe(true);
		for (let k = 0; segs.length && k <= drawn.length; k++) {
			if (inRef(segs, k)) continue;
			const pos = k === 0 ? sourceStart(segs, 0)! : sourceEnd(segs, k)!;
			const at = renderedPoint(stop.el, body, span, pos, chrome);
			expect(at, `line ${stop.line} offset ${k}`).not.toBeNull();
			const before = renderedPrefix(stop.el, at!.node, at!.offset, chrome);
			expect(before?.length, `line ${stop.line} offset ${k}`).toBe(k);
			expect(drawnOffset(segs, sourceStart(segs, k)!)).toBe(k);
		}
	}
}

for (const [surface, [draw, chrome]] of Object.entries(SURFACES)) {
	for (const [justify, breaks] of SETTINGS) {
		for (const [name, body] of Object.entries(BODIES)) {
			it(`${surface}, justify ${justify}, breaks ${breaks}: ${name} draws its segments`, async () => {
				prefs.set('justify', justify);
				prefs.set('breaks', breaks);
				const { stops } = draw(body);
				if (justify !== 'off' && name === 'prose')
					await vi.waitFor(() => expect(host.querySelector('.kp-line + .kp-line')).not.toBeNull());
				expect(stops.length).toBeGreaterThan(3);
				checkStops(body, stops, chrome);
			});
		}
	}

	it(`${surface}: a hyphenated line break doesn't draw a space`, async () => {
		prefs.set('justify', 'kp-hyphen');
		host.style.width = '180px';
		const body =
			'Extraordinarily incomprehensible characteristics notwithstanding, internationalization ' +
			'and well-established institutionalization predominantly overwhelm.';
		const { stops } = draw(body);
		await vi.waitFor(() => expect(host.querySelector('[data-hyphen]')).not.toBeNull(), {
			timeout: 5000
		});
		checkStops(body, stops, chrome);
	});
}

it('a justified paragraph sets more than one line, and a run of spaces draws one', async () => {
	prefs.set('justify', 'kp');
	const { stops } = desktop(PROSE);
	await vi.waitFor(() => expect(host.querySelector('.kp-line + .kp-line')).not.toBeNull());
	const p = stops.find((s) => s.line === 2)!;
	expect(isJustified(p.el, deskChrome)).toBe(true);
	expect(drawnText(p.el, deskChrome)).toContain('two spaces');
	expect(drawnText(p.el, deskChrome)).toContain('code span');
});

describe('the source of a selection', () => {
	function select(from: [Node, number], to: [Node, number]): Range {
		const r = document.createRange();
		r.setStart(...from);
		r.setEnd(...to);
		return r;
	}

	function textOf(word: string): [Text, number] {
		const w = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
		for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
			const at = t.data.indexOf(word);
			if (at !== -1 && !t.parentElement?.closest('.kp-probe, .tagrow')) return [t, at];
		}
		throw new Error(`no text node holds ${word}`);
	}

	it('is tight around the drawn text, across blocks', () => {
		const { stopOf } = desktop(LISTS);
		const [a, ai] = textOf('bold');
		const [b, bi] = textOf('alias');
		const got = selectionSource(select([a, ai + 1], [b, bi + 2]), LISTS, stopOf, deskChrome);
		expect(got.text).not.toBeNull();
		const { from, to, first, last } = got.text!;
		expect(LISTS.slice(from, to)).toBe('old** and [[Title|al');
		expect(first.line).toBe(0);
		expect(last.line).toBe(0);
		expect(got.textless).toEqual([]);
	});

	it('is only exact while both end stops draw what their segments say', () => {
		const { stopOf } = desktop(LISTS);
		const [a, ai] = textOf('bold');
		const [b, bi] = textOf('second');
		const [c, ci] = textOf('alias');
		const exact = (to: [Text, number]) =>
			selectionSource(select([a, ai], to), LISTS, stopOf, deskChrome).text!.exact;
		expect(exact([b, bi + 3])).toBe(true);
		expect(exact([c, ci + 3])).toBe(true);
		b.data = b.data.replace('second', 'sec0nd');
		expect(exact([b, bi + 3])).toBe(false);
		expect(exact([c, ci + 3])).toBe(true);
		c.data = c.data.replace('alias', 'al1as');
		expect(exact([c, ci + 3])).toBe(false);
	});

	it('leaves the delimiters at both edges out', () => {
		const { stopOf } = desktop(LISTS);
		const [a, ai] = textOf('bold');
		const got = selectionSource(select([a, ai], [a, ai + 4]), LISTS, stopOf, deskChrome);
		expect(LISTS.slice(got.text!.from, got.text!.to)).toBe('bold');
	});

	it('takes a footnote reference whole when an end is inside its label', () => {
		const body = 'see the note[^12] here';
		const { stopOf } = desktop(body);
		const [t] = textOf('12');
		const [s, si] = textOf('see');
		const got = selectionSource(select([s, si + 4], [t, 1]), body, stopOf, deskChrome);
		expect(body.slice(got.text!.from, got.text!.to)).toBe('the note[^12]');
		const [h, hi] = textOf(' here');
		const back = selectionSource(select([t, 1], [h, hi + 3]), body, stopOf, deskChrome);
		expect(body.slice(back.text!.from, back.text!.to)).toBe('[^12] he');
	});

	it('takes a footnote reference whole for a selection of its number alone', () => {
		const body = 'text[^n] after\n\n[^n]: the note';
		const { stopOf } = desktop(body);
		const [t, ti] = textOf('text');
		const sup = host.querySelector('.body [data-stop] sup.fnref')!;
		const only = selectionSource(
			select([t, ti + 4], [sup, sup.childNodes.length]),
			body,
			stopOf,
			deskChrome
		);
		expect(body.slice(only.text!.from, only.text!.to)).toBe('[^n]');
		const label = host.querySelector('.body [data-stop] sup.fnref button')!.firstChild!;
		const inner = selectionSource(select([label, 0], [label, 1]), body, stopOf, deskChrome);
		expect(body.slice(inner.text!.from, inner.text!.to)).toBe('[^n]');
	});

	it('takes a footnote reference whole for an end in the middle of its number', () => {
		const body = 'text[^12] after';
		const { stopOf } = desktop(body);
		const label = host.querySelector('.body [data-stop] sup.fnref button')!.firstChild!;
		const [a, ai] = textOf(' after');
		const starts = selectionSource(select([label, 1], [a, ai + 3]), body, stopOf, deskChrome);
		expect(body.slice(starts.text!.from, starts.text!.to)).toBe('[^12] af');
		const [t, ti] = textOf('text');
		const ends = selectionSource(select([t, ti + 2], [label, 1]), body, stopOf, deskChrome);
		expect(body.slice(ends.text!.from, ends.text!.to)).toBe('xt[^12]');
		const mid = selectionSource(select([label, 1], [label, 1]), body, stopOf, deskChrome);
		expect(mid.text).toBeNull();
	});

	it('maps a selection of a link text alone', () => {
		const body = 'see [[Old pier|the pier]] and [x](https://x.com) end';
		const { stopOf } = desktop(body);
		const a = host.querySelector('.body a.wikilink')!;
		const link = selectionSource(
			select([a, 0], [a, a.childNodes.length]),
			body,
			stopOf,
			deskChrome
		);
		expect(body.slice(link.text!.from, link.text!.to)).toBe('the pier');
		const x = host.querySelector('.body a.extlink')!;
		const ext = selectionSource(select([x, 0], [x, 1]), body, stopOf, deskChrome);
		expect(body.slice(ext.text!.from, ext.text!.to)).toBe('x');
	});

	it('gives an image or a rule alone as textless, from an element or from the text around', () => {
		const body = `alpha\n\n${IMAGE}\n\nbeta\n\n---\n\ngamma`;
		const { stopOf } = desktop(body);
		const img = host.querySelector<HTMLElement>('.body [data-stop="1"]')!;
		const r = document.createRange();
		r.selectNode(img);
		const image = selectionSource(r, body, stopOf, deskChrome);
		expect(image.text).toBeNull();
		expect(image.textless.map((s) => s.line)).toEqual([2]);
		const [a, ai] = textOf('alpha');
		const [b] = textOf('beta');
		const around = selectionSource(select([a, ai + 5], [b, 0]), body, stopOf, deskChrome);
		expect(around.text).toBeNull();
		expect(around.textless.map((s) => s.line)).toEqual([2]);
		const [g] = textOf('gamma');
		const rule = selectionSource(select([b, 4], [g, 0]), body, stopOf, deskChrome);
		expect(rule.text).toBeNull();
		expect(rule.textless.map((s) => s.line)).toEqual([6]);
	});

	it('maps a selection in a link alias, a task, a footnote definition and a cell', () => {
		const { stopOf } = desktop(LISTS + '\n\n' + BLOCKS);
		const body = LISTS + '\n\n' + BLOCKS;
		const [x, xi] = textOf('xylophone');
		const task = selectionSource(select([x, xi], [x, xi + 3]), body, stopOf, deskChrome);
		expect(task.text!.from).toBe(body.indexOf('xylophone'));
		const [f, fi] = textOf('another');
		const fn = selectionSource(select([f, fi], [f, fi + 7]), body, stopOf, deskChrome);
		expect(fn.text!.from).toBe(body.indexOf('another note'));
		const [c, ci] = textOf('cell');
		const cell = selectionSource(select([c, ci], [c, ci + 4]), body, stopOf, deskChrome);
		expect(cell.text!.from).toBe(body.indexOf('cell `x`'));
	});

	it('moves ends on elements to text, and reports textless blocks at the edges', () => {
		const { stopOf } = desktop(BLOCKS);
		const bodyEl = host.querySelector<HTMLElement>('.body')!;
		const all = select([bodyEl, 0], [bodyEl, bodyEl.childNodes.length]);
		const { range, textless } = textRange(all, stopOf, deskChrome);
		expect(range).not.toBeNull();
		expect(range!.toString().startsWith('const a')).toBe(true);
		expect(textless.map((s) => s.line)).toEqual([0, BLOCKS.split('\n').length - 1]);
		const got = selectionSource(all, BLOCKS, stopOf, deskChrome);
		expect(BLOCKS.slice(got.text!.from, got.text!.to)).toBe(
			BLOCKS.slice(BLOCKS.indexOf('const a'), BLOCKS.indexOf('The last paragraph.') + 19)
		);
	});

	it("doesn't give any text for a range over a rule alone", () => {
		const { stopOf } = desktop('alpha\n\n---\n\nbeta');
		const hr = host.querySelector('.body hr')!;
		const r = document.createRange();
		r.selectNode(hr);
		const got = selectionSource(r, 'alpha\n\n---\n\nbeta', stopOf, deskChrome);
		expect(got.text).toBeNull();
		expect(got.textless.map((s) => s.line)).toEqual([2]);
	});

	it('ends a range that ends at the start of a block after the block before it', () => {
		const body = 'alpha beta\n\ngamma';
		const { stopOf } = desktop(body);
		const [a] = textOf('alpha');
		const [g] = textOf('gamma');
		const got = selectionSource(select([a, 0], [g, 0]), body, stopOf, deskChrome);
		expect(body.slice(got.text!.from, got.text!.to)).toBe('alpha beta');
		expect(got.text!.last.line).toBe(0);
	});

	it('reads the same on the phone', () => {
		const { stopOf } = phone(LISTS);
		const [a, ai] = textOf('bold');
		const [b, bi] = textOf('nested');
		const got = selectionSource(select([a, ai + 1], [b, bi + 3]), LISTS, stopOf, phoneChrome);
		expect(LISTS.slice(got.text!.from, got.text!.to)).toBe(
			'old** and [[Title|alias]]\n- second item\n  - a nes'
		);
	});
});
