import { describe, expect, it } from 'vitest';

import { SOURCE_TYPE } from './kp-copy';
import { htmlToMarkdown, pastedText } from './paste-html';

function clipboard(types: Record<string, string>): DataTransfer {
	const dt = new DataTransfer();
	for (const [type, value] of Object.entries(types)) dt.setData(type, value);
	return dt;
}

describe('htmlToMarkdown', () => {
	it.each([
		[
			'blocks',
			'<p><b>one</b></p>\n  <div>two</div><section>three</section>',
			'**one**\n\ntwo\n\nthree'
		],
		['br', '<p><b>a</b><br>b</p>', '**a**\nb'],
		['h1', '<h1>Title</h1>', '# Title'],
		['h6', '<h6>Small <i>one</i></h6>', '###### Small *one*'],
		['b', '<p>a <b>b</b></p>', 'a **b**'],
		['strong', '<p>a <strong>b</strong></p>', 'a **b**'],
		['weight bold', '<p>a <span style="font-weight: bold">b</span></p>', 'a **b**'],
		['weight 600', '<p>a <span style="font-weight: 600">b</span></p>', 'a **b**'],
		['weight 500', '<p>a <span style="font-weight: 500">b</span> <i>c</i></p>', 'a b *c*'],
		['i', '<p>a <i>b</i></p>', 'a *b*'],
		['em', '<p>a <em>b</em></p>', 'a *b*'],
		['font-style', '<p>a <span style="font-style: italic">b</span></p>', 'a *b*'],
		['del', '<p>a <del>b</del></p>', 'a ~~b~~'],
		['s', '<p>a <s>b</s></p>', 'a ~~b~~'],
		['strike', '<p>a <strike>b</strike></p>', 'a ~~b~~'],
		['line-through', '<p>a <span style="text-decoration: line-through">b</span></p>', 'a ~~b~~'],
		['code', '<p>run <code>npm i</code></p>', 'run `npm i`'],
		['code with a backtick', '<p><code>a`b</code></p>', '``a`b``'],
		['pre', '<pre><code>  a\n    b *c*\n</code></pre>', '```\n  a\n    b *c*\n```'],
		['a', '<p>see <a href="https://x.y/">the site</a></p>', 'see [the site](https://x.y/)'],
		['a, its text the href', '<p><a href="https://x.y/">https://x.y/</a></p>', 'https://x.y/'],
		['a with a paren', '<p><a href="https://x.y/a_(b)">wiki</a> <i>c</i></p>', 'wiki *c*'],
		['a with a space', '<p><a href="https://x.y/a b">site</a> <i>c</i></p>', 'site *c*'],
		[
			'a with a space at its end',
			'<p><a href="https://x.y/">site </a>x</p>',
			'[site](https://x.y/) x'
		],
		['a with another href', '<a href="mailto:a@b.c">mail</a> and <i>go</i>', 'mail and *go*'],
		['a with a script href', '<a href="javascript:x()">click</a> and <i>go</i>', 'click and *go*'],
		[
			'nested ul',
			'<ul><li>one</li><li>two<ul><li>deep</li></ul></li></ul>',
			'- one\n- two\n  - deep'
		],
		['ol', '<ol><li>one</li><li>two<ol><li>deep</li></ol></li></ol>', '1. one\n2. two\n  1. deep'],
		['li with a p', '<ul><li><p>one</p></li><li><p>two</p></li></ul>', '- one\n- two'],
		[
			'li with a checkbox',
			'<ul><li><input type="checkbox" checked> done</li><li><input type="checkbox"> open</li></ul>',
			'- [x] done\n- [ ] open'
		],
		['li with a box glyph', '<ul><li>☑ done</li><li>☐ open</li></ul>', '- [x] done\n- [ ] open'],
		['blockquote', '<blockquote><p>a</p><p><b>b</b></p></blockquote>', '> a\n>\n> **b**'],
		['hr', '<p><b>a</b></p><hr><p>b</p>', '**a**\n\n---\n\nb'],
		[
			'table',
			'<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td><b>2</b></td></tr></table>',
			'| a | b |\n| --- | --- |\n| 1 | **2** |'
		],
		[
			'table with a pipe',
			'<table><tr><td>a|b</td><td>c</td></tr><tr><td>d</td><td>e</td></tr></table>',
			'a|b c\nd e'
		],
		[
			'nothing',
			'<meta charset="utf-8"><style>p{}</style><script>x()</script><!-- c --><p><img src="x.png"><b>a</b></p>',
			'**a**'
		],
		['any other element', '<p><font color="red"><b>a</b> b</font></p>', '**a** b'],
		[
			'Google Docs bold',
			'<b style="font-weight:normal"><p><span style="font-weight:700">Bold</span> text</p></b>',
			'**Bold** text'
		],
		['weight 400 on a b', '<p><b style="font-weight:400">a</b> <i>b</i></p>', 'a *b*'],
		['a mark and its spaces', '<p><b>word </b>next</p>', '**word** next'],
		['an empty mark', '<p>a<b></b> <i> </i>b <em>c</em></p>', 'a b *c*'],
		['markup in the text', '<p>5*3 and a_b <b>x</b></p>', '5*3 and a_b **x**'],
		['a nested mark', '<p><b>a <strong>b</strong> <i>c</i></b></p>', '**a b *c***']
	])('converts %s', (_name, html, md) => {
		expect(htmlToMarkdown(html)).toBe(md);
	});

	it.each([
		['no formatting', '<div><span style="color:#000">let x = 1;</span></div>'],
		['the app’s own HTML', '<div data-ashtwin><p><strong>a</strong></p></div>'],
		['nothing to write', '<p><b> </b><img src="x.png"></p>']
	])('is null for %s', (_name, html) => {
		expect(htmlToMarkdown(html)).toBeNull();
	});
});

describe('pastedText', () => {
	it.each([
		[{ 'text/html': '<p>a <b>bold</b> word</p>', 'text/plain': 'a bold word' }, 'a **bold** word'],
		[
			{
				'text/html': '<p>see <a href="https://x.y/">the site</a></p>',
				'text/plain': 'see the site'
			},
			'see [the site](https://x.y/)'
		],
		[{ 'text/html': '<a href="mailto:a@b.c">mail</a> and <i>go</i>' }, 'mail and *go*'],
		[
			{ 'text/html': '<ul><li>one</li><li>two<ul><li>deep</li></ul></li></ul>' },
			'- one\n- two\n  - deep'
		],
		[{ 'text/html': '<ul><li>☑ done</li><li>☐ open</li></ul>' }, '- [x] done\n- [ ] open'],
		[
			{
				'text/html':
					'<b style="font-weight:normal"><p><span style="font-weight:700">Bold</span> text</p></b>'
			},
			'**Bold** text'
		],
		[
			{
				'text/html': '<div><span style="color:#000">let x = 1;</span></div>',
				'text/plain': 'let x = 1;'
			},
			'let x = 1;'
		],
		[{ 'text/html': '<div data-ashtwin><p><strong>a</strong></p></div>', 'text/plain': 'a' }, 'a'],
		[
			{
				'text/html': '<div data-ashtwin><p><strong>a</strong></p></div>',
				'text/plain': 'a',
				[SOURCE_TYPE]: '**a**'
			},
			'**a**'
		],
		[{ 'text/html': '<a href="javascript:x()">click</a> and <i>go</i>' }, 'click and *go*'],
		[{ 'text/plain': 'plain *text*' }, 'plain *text*'],
		[{ 'text/html': '<b>x</b>', 'text/plain': 'x', 'vscode-editor-data': '{}' }, 'x']
	])('pastes %j into a paragraph as %j', (types, out) => {
		expect(pastedText(clipboard(types), false)).toBe(out);
	});

	it('takes text/plain in a code block', () => {
		const types = { 'text/html': '<p><b>x</b></p>', 'text/plain': 'x', [SOURCE_TYPE]: '**x**' };
		expect(pastedText(clipboard(types), true)).toBe('x');
	});
});
