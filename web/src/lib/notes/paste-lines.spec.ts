import { describe, expect, it } from 'vitest';

import { listPrefix } from './md';
import { pasteLines, webLinkPaste } from './paste-lines';

function paste(src: string, text: string, parent: 'open' | 'closed' | null = null) {
	const lines = src.split('\n');
	const line = lines.findIndex((l) => l.includes('|'));
	const at = lines[line]!.indexOf('|') - listPrefix(lines[line]!.replace('|', '')).length;
	return pasteLines(src.replace('|', ''), line, at, text, parent);
}

describe('pasteLines', () => {
	it.each([
		['- one|', 'two\nthree', '- onetwo\n- three'],
		['- a |z', 'b\nc', '- a b\n- cz'],
		['- a|', '\n- b\n  - c\n- d', '- a\n- b\n  - c\n- d'],
		['- |', '- one\n- two', '- one\n- two'],
		['1. a|', '\nb\nc', '1. a\n2. b\n3. c'],
		['- [ ] a|', '\n- [x] b\nc', '- [ ] a\n- [x] b\n- [ ] c'],
		['- a|', 'b\n\nc\n', '- ab\n- c']
	])('pastes into %j the text %j', (src, text, out) => {
		expect(paste(src, text)?.body).toBe(out);
	});

	it('is null when no later line has text', () => {
		expect(paste('- a|', 'b\n')).toBeNull();
		expect(paste('- a|', 'b\n  \n')).toBeNull();
		expect(paste('- a|', 'b')).toBeNull();
	});

	it('puts the caret after the pasted text in the last new item', () => {
		expect(paste('- a |z', 'b\nc')).toEqual({ body: '- a b\n- cz', line: 1, at: 1, seam: 0 });
		expect(paste('- [ ] a|', '\nc')).toMatchObject({ line: 1, at: 5 });
	});

	it('keeps a marker on the first line when text is before the caret', () => {
		expect(paste('- a|', '- b\nc')?.body).toBe('- a- b\n- c');
	});

	it('sets depth by indent, one level at most deeper than the line before', () => {
		expect(paste('- a|', '\n  x\n      y\nz')?.body).toBe('- a\n- x\n  - y\n- z');
		expect(paste('- a|', '\n\tx\n\t\ty\n\tz')?.body).toBe('- a\n- x\n  - y\n- z');
		expect(paste('- a|', 'x\n  y')?.body).toBe('- ax\n  - y');
	});

	it('is never shallower than the item that took the paste', () => {
		expect(paste('- top\n  - a|', '  b\nc')?.body).toBe('- top\n  - a  b\n  - c');
	});

	it('numbers a nested ordered run from one', () => {
		expect(paste('1. a|', '\nb\n  c\n  d\ne')?.body).toBe('1. a\n2. b\n  1. c\n  2. d\n3. e');
	});

	it('places the items as Enter places its item', () => {
		const body = '- a|\n  - child\n- z';
		expect(paste(body, '\nb\nc', 'open')).toMatchObject({
			body: '- a\n  - b\n  - c\n  - child\n- z',
			line: 2,
			seam: 1
		});
		expect(paste(body, '\nb\nc', 'closed')).toMatchObject({
			body: '- a\n  - child\n- b\n- c\n- z',
			line: 3,
			seam: 0
		});
	});
});

describe('webLinkPaste', () => {
	const url = 'https://example.com';
	const paste = (text: string, clip = url, made = -1) => {
		const at = text.indexOf('^');
		const t = text.replaceAll('^', '');
		const end = Math.max(at, text.lastIndexOf('^') - 1);
		const sp = webLinkPaste(t, at, end, clip, { from: made, was: '' });
		if (!sp) return null;
		const out = t.slice(0, sp.from) + sp.insert + t.slice(sp.to);
		return out.slice(0, sp.head) + '^' + out.slice(sp.head);
	};

	it('makes the whole link a web link of its alias, the caret after it', () => {
		expect(paste('see [[^|the probe]] now')).toBe('see [the probe](https://example.com)^ now');
		expect(paste('[[^|the probe]]', 'https://ex.com/a_(b)')).toBe(
			'[the probe](https://ex.com/a_%28b%29)^'
		);
		expect(paste('see [[^|the probe]] now', `  ${url}\n`)).toBe(
			'see [the probe](https://example.com)^ now'
		);
	});

	it('is null for a typed title, no alias, a paste that is not a URL, or code', () => {
		expect(paste('see [[Ga^|the probe]] now')).toBeNull();
		expect(paste('see [[^]] now')).toBeNull();
		expect(paste('see [[^|the probe]] now', 'the probe')).toBeNull();
		expect(paste('`see [[^|the probe]]` now')).toBeNull();
		expect(paste('```\nsee [[^|the probe]]\n```')).toBeNull();
	});

	it('fills the empty address of a web link, over its scheme', () => {
		expect(paste('see [the probe](https://^) now', url, 4)).toBe(
			'see [the probe](https://example.com)^ now'
		);
		expect(paste('[the probe](https://^)', 'https://ex.com/a_(b)|c', 0)).toBe(
			'[the probe](https://ex.com/a_%28b%29%7Cc)^'
		);
	});

	it('stays before the ) of a link typed by hand, which may be the text’s', () => {
		expect(paste('(see [x](https://^)')).toBe('(see [x](https://example.com^)');
	});

	it('gives a link a new address, from a selection in its text or its address', () => {
		const old = 'https://old.com/a';
		expect(paste(`[the ^probe^](${old})`)).toBe('[the probe](https://example.com)^');
		expect(paste(`[x](^${old}^)`, 'https://ex.com/a_(b)')).toBe('[x](https://ex.com/a_%28b%29^)');
		expect(paste('[x](https://^old.com^/a)')).toBe('[x](https://example.com^/a)');
		expect(paste('[x](^https://old.com^)', 'new.com')).toBe('[x](https://new.com^)');
		expect(paste('[^two^\nwords](https://old.com)')).toBe('[two\nwords](https://example.com)^');
		expect(paste('[x](https://old.com/^a^)', 'b_(c)')).toBe('[x](https://old.com/b_%28c%29^)');
	});

	it('is null for a selection that crosses the edge of a link', () => {
		expect(paste('^a [x^](https://old.com)')).toBeNull();
		expect(paste('[x^](https://old.com) b^')).toBeNull();
		expect(paste('^[x](https://old.com)^')).toBeNull();
	});

	it('takes a paste in either half of an empty web link, the caret where the text goes', () => {
		expect(paste('see [^](https://) now')).toBe('see [^](https://example.com) now');
		expect(paste('see [](https://^) now')).toBe('see [^](https://example.com) now');
	});

	it('escapes a part of an address', () => {
		expect(paste('[the](https://^)', 'ex.com/a_(b)')).toBe('[the](https://ex.com/a_%28b%29^)');
		expect(paste('[the](https://ex.com/^)', 'a_(b)')).toBe('[the](https://ex.com/a_%28b%29^)');
	});

	it('leaves a paste into the text, or of words into the address, as text', () => {
		expect(paste('[the^](https://)')).toBeNull();
		expect(paste('[the](https://^)', 'two words')).toBeNull();
	});
});
