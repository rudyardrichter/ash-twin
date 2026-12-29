import { parseBlocksRaw, shownText, type Block, type ListItem } from './md';
import type { Hit, Note } from './types';
import { wordFinder } from './word-index';

const WIDTH = 80;
const LEAD = 20;
/** A preview reads to the end of the next line, or this many characters. */
const LINE = 400;

/** Text with no match has no markdown, so the reader shows it as written.
    A line that starts with blank space is a match, since the reader can drop it. */
const MARKED = /[*_~`[|]|^(?:[-+#>]|[^\S\n]|\d+[.)] )/m;

export function hitOf(n: Note, snippet: string): Hit {
	return {
		id: n.id,
		owner: n.owner,
		title: n.title,
		tags: n.tags,
		updated_at: n.updated_at,
		snippet,
		draft: n.titled === false
	};
}

/** The shortest head of `body` with more than `chars` characters other
    than newlines, or all of it. */
function head(body: string, chars: number): string {
	let end = 0;
	for (let kept = 0; end < body.length && kept <= chars; end++) if (body[end] !== '\n') kept++;
	return body.slice(0, end);
}

function oneLine(text: string): string {
	const line = text.replace(/\n+/g, ' ');
	return line.length > WIDTH ? line.slice(0, WIDTH) + '…' : line;
}

export function opening(body: string): string {
	// only flatten the head, because a load or a refresh runs this for every note at once
	return oneLine(head(body, WIDTH));
}

function listText(items: ListItem[]): string {
	return items
		.flatMap((it) => [
			[it.mark, shownText(it.inline)].filter(Boolean).join(' '),
			listText(it.children)
		])
		.filter(Boolean)
		.join('\n');
}

function blockText(b: Block): string {
	if (b.kind === 'list') return listText(b.items);
	if (b.kind === 'codeblock') return b.text;
	if (b.kind === 'image') return b.alt;
	if (b.kind === 'hr') return '';
	if (b.kind === 'table')
		return [b.head, ...b.rows].map((row) => row.map(shownText).join(' ')).join('\n');
	return shownText(b.inline);
}

export function shown(md: string): string {
	return parseBlocksRaw(md).map(blockText).filter(Boolean).join('\n').trim();
}

/** The start of what the reader shows for `body`: more than `need`
    characters, or all of it. */
function shownStart(body: string, need: number): string {
	body = body.trimStart();
	const start = head(body, WIDTH);
	if (!MARKED.test(start)) return start === body ? start.trimEnd() : start;
	for (let chars = need * 1.5; ; chars = 4 * chars + WIDTH) {
		const at = head(body, chars).length;
		// A cut inside a line can split a link or an image, and a cut under the
		// first row of a table doesn't leave a table. Each then shows as written.
		const lines = body.slice(at, at + LINE).split('\n', 2);
		const cut = at + lines.join('\n').length;
		const text = shown(body.slice(0, cut));
		// the last line can be such a first row, so its characters don't count
		const sure = text.replace(/\n/g, '').length - (lines[1]?.length ?? 0);
		if (cut === body.length || sure > need) return text;
	}
}

/**
 * The start of `body` on one line, as the reader shows it. A row of a search
 * should take `opening`, because a dropped address or link target can have
 * the word that the search found.
 */
export function preview(body: string): string {
	return oneLine(shownStart(body, WIDTH));
}

export function previewLine(body: string): string {
	const line = shownStart(body, 0)
		.split('\n')
		.find((l) => l.trim());
	return oneLine(line?.trim() ?? '');
}

function back(body: string, at: number, chars: number): number {
	let i = at;
	for (let kept = 0; kept < chars && i > 0; kept++) {
		i--;
		while (body[i] === '\n' && body[i - 1] === '\n') i--;
	}
	return i;
}

/**
 * The returned function gives one line of a body, around its first whole
 * word that is one of `text`'s words as the word index compares them.
 */
export function snippetFor(text: string): (body: string) => string {
	const find = wordFinder(text);
	return (body) => {
		const at = find(body);
		const from = at < 0 ? 0 : back(body, at, LEAD);
		return from > 0 ? '…' + opening(body.slice(from)) : opening(body);
	};
}
