import { describe, expect, it } from 'vitest';

import { noteHtml } from './copy';

const ROOT = '<div data-ashtwin>';

/** The HTML inside the root that marks it as the app's. */
function html(body: string, breaks?: boolean): string {
	const out = noteHtml(body, breaks);
	expect(out.startsWith(ROOT) && out.endsWith('</div>')).toBe(true);
	return out.slice(ROOT.length, -'</div>'.length);
}

describe('noteHtml', () => {
	it('puts the whole note in one marked root', () => {
		expect(noteHtml('para\n\n- item')).toBe(
			'<div data-ashtwin><p>para</p>\n<ul><li>item</li></ul></div>'
		);
	});

	it('renders headings, paragraphs and inline styles', () => {
		expect(html('# Title\n\nsome **bold** and `code` and ~~gone~~')).toBe(
			'<h1>Title</h1>\n<p>some <strong>bold</strong> and <code>code</code> and <s>gone</s></p>'
		);
	});

	it('carries a newline in a paragraph or a quote as a line break', () => {
		expect(html('one\n*two\nthree*\n\n> a\n> b')).toBe(
			'<p>one<br><em>two<br>three</em></p>\n<blockquote><p>a<br>b</p></blockquote>'
		);
	});

	it('joins those lines with a space when line breaks are off', () => {
		expect(html('one\n*two\nthree*\n\n> a\n> b', false)).toBe(
			'<p>one <em>two three</em></p>\n<blockquote><p>a b</p></blockquote>'
		);
	});

	it('keeps an external link and flattens a wikilink to its title', () => {
		expect(html('see [docs](https://ex.com/a) and [[Some note]]')).toBe(
			'<p>see <a href="https://ex.com/a">docs</a> and Some note</p>'
		);
	});

	it('escapes markup in text, code and hrefs', () => {
		expect(html('a <b> & `x <y>`')).toBe('<p>a &lt;b&gt; &amp; <code>x &lt;y&gt;</code></p>');
		expect(html('[q](https://ex.com/?a="b")')).toBe(
			'<p><a href="https://ex.com/?a=&quot;b&quot;">q</a></p>'
		);
	});

	it('nests lists and marks tasks with a box', () => {
		expect(html('- a\n  - [ ] b\n  - [x] c')).toBe(
			'<ul><li>a<ul><li>☐ b</li><li>☑ c</li></ul></li></ul>'
		);
	});

	it('numbers an ordered level and keeps its first marker', () => {
		expect(html('3. c\n4. d')).toBe('<ol start="3"><li>c</li><li>d</li></ol>');
	});

	it('counts nested ordered levels 1, a, i, then 1 again, as the readers show them', () => {
		expect(html('1. a\n  2. b\n    1. c\n      1. d')).toBe(
			'<ol><li>a<ol type="a" start="2"><li>b<ol type="i"><li>c<ol><li>d</li></ol></li></ol></li></ol></li></ol>'
		);
	});

	it('falls back to bullets when one item on the level is unnumbered', () => {
		expect(html('1. a\n- b')).toBe('<ul><li>a</li><li>b</li></ul>');
	});

	it('renders quotes, rules, code blocks and footnotes', () => {
		expect(html('> quoted\n\n---\n\n```js\nlet x = 1 < 2;\n```\n\ntext[^1]\n\n[^1]: note')).toBe(
			'<blockquote><p>quoted</p></blockquote>\n<hr>\n' +
				'<pre><code>let x = 1 &lt; 2;</code></pre>\n' +
				'<p>text<sup>1</sup></p>\n<p><sup>1</sup> note</p>'
		);
	});

	// A relative /api/blobs src resolves in no app that receives the paste.
	it('carries an image as its reference, not an img tag', () => {
		const name = `${'a'.repeat(32)}-642x402.png`;
		expect(html(`![a <b> sweep](${name})`)).toBe(`<p>![a &lt;b&gt; sweep](${name})</p>`);
	});

	it('renders a table, carrying both sources of alignment', () => {
		// `n` is right by the delimiter row, `v` only because the column is
		// all figures; `k` is prose and stays put.
		expect(html('| k | n | v |\n|---|---:|---|\n| a | 1 | 2.5 |')).toBe(
			'<table><thead><tr><th>k</th><th style="text-align:right">n</th>' +
				'<th style="text-align:right">v</th></tr></thead>' +
				'<tbody><tr><td>a</td><td style="text-align:right">1</td>' +
				'<td style="text-align:right">2.5</td></tr></tbody></table>'
		);
	});

	it('keeps cell inlines in the table it renders', () => {
		expect(html('| a |\n|---|\n| `x` and [[Some note]] |')).toBe(
			'<table><thead><tr><th>a</th></tr></thead>' +
				'<tbody><tr><td><code>x</code> and Some note</td></tr></tbody></table>'
		);
	});

	it('is empty for an empty body', () => {
		expect(html('')).toBe('');
	});
});
