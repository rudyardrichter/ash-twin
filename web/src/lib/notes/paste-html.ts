import { SOURCE_TYPE } from './kp-copy';

const FORMATTED =
	'a[href], b, strong, i, em, del, s, strike, code, pre, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, table, hr, input[type=checkbox]';

const SKIP = new Set(['IMG', 'SCRIPT', 'STYLE', 'META', 'HEAD', 'TITLE', 'LINK', 'TEMPLATE']);
const BLOCKS = new Set([
	'ADDRESS',
	'ARTICLE',
	'ASIDE',
	'BLOCKQUOTE',
	'BODY',
	'DD',
	'DETAILS',
	'DIV',
	'DL',
	'DT',
	'FIELDSET',
	'FIGCAPTION',
	'FIGURE',
	'FOOTER',
	'FORM',
	'H1',
	'H2',
	'H3',
	'H4',
	'H5',
	'H6',
	'HEADER',
	'HR',
	'LI',
	'MAIN',
	'NAV',
	'OL',
	'P',
	'PRE',
	'SECTION',
	'SUMMARY',
	'TABLE',
	'UL'
]);
const BLOCK_SEL = [...BLOCKS].join(', ');
const LINK_RE = /^https?:\/\/[^)\s]+$/;
const BOX_RE = /^([☐☑]) /;

interface Marks {
	bold: boolean;
	italic: boolean;
	strike: boolean;
}

type Mark = keyof Marks;

const MARKS: Mark[] = ['bold', 'italic', 'strike'];
const DELIMS: Record<Mark, string> = { bold: '**', italic: '*', strike: '~~' };
const PLAIN: Marks = { bold: false, italic: false, strike: false };

const isBlock = (n: Node): n is Element => n instanceof Element && BLOCKS.has(n.tagName);
const isList = (n: Element) => n.tagName === 'UL' || n.tagName === 'OL';

function weight(style: CSSStyleDeclaration): boolean | undefined {
	const w = style.fontWeight;
	if (w === 'bold' || w === 'bolder') return true;
	if (w === 'normal' || w === 'lighter') return false;
	const n = parseInt(w, 10);
	return Number.isNaN(n) ? undefined : n >= 600;
}

function marks(el: Element): Partial<Marks> {
	const tag = el.tagName;
	const out: Partial<Marks> = {};
	if (tag === 'B' || tag === 'STRONG') out.bold = true;
	if (tag === 'I' || tag === 'EM') out.italic = true;
	if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') out.strike = true;
	if (!(el instanceof HTMLElement)) return out;
	const style = el.style;
	out.bold = weight(style) ?? out.bold;
	if (style.fontStyle === 'italic' || style.fontStyle === 'oblique') out.italic = true;
	else if (style.fontStyle === 'normal') out.italic = false;
	if (`${style.textDecorationLine} ${style.textDecoration}`.includes('line-through'))
		out.strike = true;
	return out;
}

function around(inner: string, f: (core: string) => string): string {
	const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
	return m?.[2] ? `${m[1]}${f(m[2])}${m[3]}` : inner;
}

function fence(text: string, ch: '`' | '~', min: number): string {
	let n = min;
	for (const run of text.match(ch === '`' ? /`+/g : /~+/g) ?? []) n = Math.max(n, run.length + 1);
	return ch.repeat(n);
}

function codeSpan(text: string): string {
	const f = fence(text, '`', 1);
	const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
	return `${f}${pad}${text}${pad}${f}`;
}

function inline(n: Node, on: Marks): string {
	if (n.nodeType === Node.TEXT_NODE) return (n.textContent ?? '').replace(/\s+/g, ' ');
	if (!(n instanceof Element) || SKIP.has(n.tagName)) return '';
	if (n.tagName === 'BR') return '\n';
	if (n.tagName === 'CODE') return codeSpan(n.textContent ?? '');
	if (n.tagName === 'A') {
		const href = n.getAttribute('href')?.trim() ?? '';
		const text = children(n, on);
		if (!LINK_RE.test(href)) return text;
		return around(text, (core) => (core === href ? href : `[${core}](${href})`));
	}
	const set = marks(n);
	const next = { ...on };
	const opened: Mark[] = [];
	for (const k of MARKS) {
		const v = set[k];
		if (v === undefined) continue;
		next[k] = v;
		if (v && !on[k]) opened.push(k);
	}
	let out = children(n, next);
	for (const k of opened.reverse()) out = around(out, (core) => DELIMS[k] + core + DELIMS[k]);
	return out;
}

function children(el: Element, on: Marks): string {
	let out = '';
	for (const c of el.childNodes) out += inline(c, on);
	return out;
}

function tidy(run: string): string {
	return run
		.split('\n')
		.map((l) => l.replace(/ +/g, ' ').trim())
		.join('\n')
		.replace(/^\n+|\n+$/g, '');
}

/** An inline element around a block, as Google Docs writes a copy, doesn't add a mark. */
function blocks(nodes: Iterable<Node>): string[] {
	const out: string[] = [];
	let run = '';
	const flush = () => {
		const t = tidy(run);
		if (t) out.push(t);
		run = '';
	};
	for (const n of nodes) {
		const wraps = n instanceof Element && !SKIP.has(n.tagName) && n.querySelector(BLOCK_SEL);
		if (isBlock(n)) {
			flush();
			out.push(...block(n));
		} else if (wraps) {
			flush();
			out.push(...blocks(n.childNodes));
		} else run += inline(n, PLAIN);
	}
	flush();
	return out;
}

const oneLine = (nodes: Iterable<Node>) => tidy(blocks(nodes).join(' ')).replace(/\n/g, ' ');

function block(el: Element): string[] {
	const tag = el.tagName;
	const h = /^H([1-6])$/.exec(tag);
	const lines: string[] = [];
	if (h) {
		const text = oneLine(el.childNodes);
		if (text) lines.push(`${'#'.repeat(Number(h[1]))} ${text}`);
	} else if (tag === 'HR') lines.push('---');
	else if (tag === 'PRE') {
		const text = (el.textContent ?? '').replace(/\n$/, '');
		const f = fence(text, '`', 3);
		lines.push(`${f}\n${text}\n${f}`);
	} else if (tag === 'BLOCKQUOTE') {
		const inner = blocks(el.childNodes).join('\n\n');
		if (inner) lines.push(inner.replace(/^/gm, '> ').replace(/^> $/gm, '>'));
	} else if (isList(el)) list(el, 0, lines);
	else if (tag === 'LI') item(el, 0, '- ', lines);
	else if (el instanceof HTMLTableElement) lines.push(...table(el));
	else return blocks(el.childNodes);
	return lines.length ? [lines.join('\n')] : [];
}

function list(el: Element, depth: number, out: string[]) {
	const ordered = el.tagName === 'OL';
	let n = parseInt(el.getAttribute('start') ?? '', 10);
	if (Number.isNaN(n)) n = 1;
	for (const c of el.children) {
		if (c.tagName === 'LI') item(c, depth, ordered ? `${n++}. ` : '- ', out);
		else if (isList(c)) list(c, depth + 1, out);
	}
}

function item(li: Element, depth: number, marker: string, out: string[]) {
	const nested = [...li.children].filter(isList);
	const own = [...li.childNodes].filter((n) => !(n instanceof Element && isList(n)));
	const check = [...li.querySelectorAll('input[type=checkbox]')].find(
		(c) => c.closest('li') === li
	);
	let text = oneLine(own);
	let box = check ? (check.hasAttribute('checked') ? '[x] ' : '[ ] ') : '';
	const glyph = BOX_RE.exec(text);
	if (!box && glyph) {
		box = glyph[1] === '☑' ? '[x] ' : '[ ] ';
		text = text.slice(glyph[0].length);
	}
	if (text || box) out.push(`${'  '.repeat(depth)}${marker}${box}${text}`.trimEnd());
	for (const c of nested) list(c, depth + 1, out);
}

/** A cell with a pipe would end its cell early, so such a table is rows of text. */
function table(el: HTMLTableElement): string[] {
	const rows = [...el.rows].map((r) => [...r.cells].map((c) => oneLine(c.childNodes)));
	const [head, ...rest] = rows;
	if (!head) return [];
	if (rows.some((r) => r.some((c) => c.includes('|'))))
		return rows.map((r) => r.filter(Boolean).join(' '));
	const width = Math.max(...rows.map((r) => r.length));
	const line = (r: string[]) =>
		`| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`;
	return [line(head), line(Array<string>(width).fill('---')), ...rest.map(line)];
}

/** Null when the paste should use its `text/plain`. */
export function htmlToMarkdown(html: string): string | null {
	try {
		const doc = new DOMParser().parseFromString(html, 'text/html');
		if (doc.querySelector('[data-ashtwin]')) return null;
		const styled = [...doc.body.querySelectorAll('[style]')].some((el) =>
			Object.values(marks(el)).some(Boolean)
		);
		if (!styled && !doc.body.querySelector(FORMATTED)) return null;
		return blocks(doc.body.childNodes).join('\n\n') || null;
	} catch {
		return null;
	}
}

export function pastedText(data: DataTransfer, code: boolean): string {
	const plain = data.getData('text/plain');
	if (code) return plain;
	const source = data.getData(SOURCE_TYPE);
	if (source) return source;
	const html = data.types.includes('vscode-editor-data') ? '' : data.getData('text/html');
	return (html && htmlToMarkdown(html)) || plain;
}
