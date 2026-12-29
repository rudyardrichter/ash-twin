// The HTML comes from md.ts's parse, not the rendered DOM. Closed folds hide
// whole subtrees from the DOM, and it has the app's line spans and buttons.

import { dropRejection } from '$lib/app/errors';
import { prefs } from '$lib/app/prefs.svelte';
import { imageLineText } from '$lib/blobs/name';

import { marked, SOURCE_TYPE } from './kp-copy';
import {
	FENCE_CLOSE_RE,
	FENCE_RE,
	parseBlocks,
	parseBlocksRaw,
	softBreaks,
	type Block,
	type Inline,
	type ListItem
} from './md';
import { permalink } from './permalink';
import type { Note } from './types';

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ESC[c]!);

function inlines(nodes: Inline[]): string {
	return nodes.map(inline).join('');
}

function inline(n: Inline): string {
	switch (n.kind) {
		case 'text':
			return esc(n.text).replaceAll('\n', '<br>');
		case 'code':
			return `<code>${esc(n.text)}</code>`;
		case 'strong':
			return `<strong>${inlines(n.children)}</strong>`;
		case 'em':
			return `<em>${inlines(n.children)}</em>`;
		case 'del':
			return `<s>${inlines(n.children)}</s>`;
		// a wikilink resolves against this app's titles and nowhere else
		case 'link':
			return esc(n.text ?? n.title);
		case 'extlink':
			return `<a href="${esc(n.href)}">${esc(n.text)}</a>`;
		case 'fnref':
			return `<sup>${esc(n.label)}</sup>`;
	}
}

/** md.ts puts numbered and bulleted siblings in one `items` array. A nested
    ordered list counts 1, a, i by depth, as the readers show it (ordLabel). */
function list(items: ListItem[], depth = 0): string {
	const ordered = items.every((it) => it.ord !== null);
	const tag = ordered ? 'ol' : 'ul';
	const style = ordered ? ['', ' type="a"', ' type="i"'][depth % 3] : '';
	const start = ordered && items[0]!.ord !== 1 ? ` start="${items[0]!.ord}"` : '';
	const li = items
		.map((it) => {
			const box = it.todo === null ? '' : it.todo ? '☑ ' : '☐ ';
			const kids = it.children.length ? list(it.children, depth + 1) : '';
			return `<li>${box}${inlines(it.inline)}${kids}</li>`;
		})
		.join('');
	return `<${tag}${style}${start}>${li}</${tag}>`;
}

function block(b: Block, breaks: boolean): string {
	switch (b.kind) {
		case 'p':
			return `<p>${inlines(breaks ? b.inline : softBreaks(b.inline))}</p>`;
		case 'h':
			return `<h${b.level}>${inlines(b.inline)}</h${b.level}>`;
		case 'quote':
			return `<blockquote><p>${inlines(breaks ? b.inline : softBreaks(b.inline))}</p></blockquote>`;
		case 'codeblock':
			return `<pre><code>${esc(b.text)}</code></pre>`;
		case 'hr':
			return '<hr>';
		case 'fndef':
			return `<p><sup>${esc(b.label)}</sup> ${inlines(b.inline)}</p>`;
		// the markdown, not an <img>; a relative /api/blobs src resolves in no app
		// that receives the paste
		case 'image':
			return `<p>${esc(imageLineText(b))}</p>`;
		case 'list':
			return list(b.items);
		// Inline styles, not the obsolete `align` attribute; the word processors
		// that receive a paste honor the style.
		case 'table': {
			const cell = (tag: 'th' | 'td', c: number, nodes: Inline[]) => {
				const style = b.align[c] ? ` style="text-align:${b.align[c]}"` : '';
				return `<${tag}${style}>${inlines(nodes)}</${tag}>`;
			};
			const head = b.head.map((c, i) => cell('th', i, c)).join('');
			const rows = b.rows
				.map((r) => `<tr>${r.map((c, i) => cell('td', i, c)).join('')}</tr>`)
				.join('');
			return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
		}
	}
}

const render = (blocks: Block[], breaks = prefs.breaks === 'on') =>
	marked(blocks.map((b) => block(b, breaks)).join('\n'));

export function noteHtml(body: string, breaks?: boolean): string {
	return render(parseBlocks(body), breaks);
}

/** Code lines selected below the fence `open`, without the line that closes it. */
function codeText(src: string, open: string): string {
	const cut = src.lastIndexOf('\n');
	const close = src.slice(cut + 1).match(FENCE_CLOSE_RE)?.[1];
	return close && close.length >= open.length ? src.slice(0, cut) : src;
}

/**
 * Stops the event, or the body's copy listener writes the selection again
 * from the DOM. `first` is the block's first line, since a selection inside a
 * code block has no fence of its own.
 */
export function copySource(e: ClipboardEvent, src: string, first: string): boolean {
	if (!src || !e.clipboardData) return false;
	e.preventDefault();
	e.stopPropagation();
	const open = first.match(FENCE_RE)?.[1];
	// parseBlocksRaw, since parseBlocks would evict the note's parse from its cache
	const html =
		open && !src.startsWith('```')
			? marked(`<pre><code>${esc(codeText(src, open))}</code></pre>`)
			: render(parseBlocksRaw(src));
	e.clipboardData.setData('text/plain', src);
	e.clipboardData.setData(SOURCE_TYPE, src);
	e.clipboardData.setData('text/html', html);
	return true;
}

export function copyMarkdown(body: string) {
	navigator.clipboard?.writeText(body).catch(dropRejection('clipboard write'));
}

export function copyRichText(body: string) {
	if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
		copyMarkdown(body);
		return;
	}
	const item = new ClipboardItem({
		'text/html': new Blob([noteHtml(body)], { type: 'text/html' }),
		'text/plain': new Blob([body], { type: 'text/plain' })
	});
	navigator.clipboard.write([item]).catch(dropRejection('clipboard write'));
}

export type CopyAs = 'link' | 'markdown' | 'rich';

export function copyNote(note: Note, as: CopyAs) {
	if (as === 'link') copyMarkdown(location.origin + permalink(note.id));
	else if (as === 'rich') copyRichText(note.body);
	else copyMarkdown(note.body);
}
