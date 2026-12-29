import { describe, expect, it } from 'vitest';

import { tapPos } from './edit';
import { lineSpan } from './segments';
import { renderedPoint, renderedPrefix } from './tap-prefix';

const none = () => false;

function block(html: string): HTMLElement {
	const el = document.createElement('p');
	el.innerHTML = html;
	return el;
}

function before(el: HTMLElement, at: { node: Text; offset: number } | null) {
	return at && renderedPrefix(el, at.node, at.offset, none);
}

describe('renderedPoint', () => {
	it('places a source offset in plain text', () => {
		const el = block('alpha beta');
		expect(before(el, renderedPoint(el, 'alpha beta', lineSpan('alpha beta', 0, 0), 6, none))).toBe(
			'alpha '
		);
		expect(
			before(el, renderedPoint(el, 'alpha beta', lineSpan('alpha beta', 0, 0), 10, none))
		).toBe('alpha beta');
	});

	it('skips the syntax rendering dropped', () => {
		const body = 'see **bold** and [[Note]] end';
		const el = block('see <strong>bold</strong> and <a>Note</a> end');
		expect(before(el, renderedPoint(el, body, lineSpan(body, 0, 0), 8, none))).toBe('see bo');
		expect(before(el, renderedPoint(el, body, lineSpan(body, 0, 0), 26, none))).toBe(
			'see bold and Note '
		);
	});

	it('walks back to what tapPos walks forward', () => {
		const body = 'go [here](https://x.com) now, **really**';
		const el = block('go <a>here</a> now, <strong>really</strong>');
		for (const prefix of ['go ', 'go he', 'go here now', 'go here now, rea']) {
			const pos = tapPos(body, 0, prefix.length);
			expect(before(el, renderedPoint(el, body, lineSpan(body, 0, 0), pos, none))).toBe(prefix);
		}
	});

	it('crosses a justified line break into the next line', () => {
		const body = 'one two three';
		const el = block('<span class="kp-line">one two</span><span class="kp-line">three</span>');
		const at = renderedPoint(el, body, lineSpan(body, 0, 0), 8, none);
		expect(at?.node.parentElement?.textContent).toBe('three');
		expect(at?.offset).toBe(0);
	});

	it('reads a line break as the newline it stands for, either way', () => {
		const body = 'one two\nthree four';
		for (const html of [
			'one two<br>three four',
			'<span class="kp-line" data-nl="">one two</span><span class="kp-line">three four</span>'
		]) {
			const el = block(html);
			const at = renderedPoint(el, body, lineSpan(body, 0, 1), 14, none);
			expect(at?.node.nodeValue).toBe('three four');
			expect(at?.offset).toBe(6);
			expect(before(el, at)).toBe('one two three ');
			expect(tapPos(body, 0, 'one two three '.length, 1)).toBe(14);
			const eol = renderedPoint(el, body, lineSpan(body, 0, 1), 7, none);
			expect(eol?.node.nodeValue).toBe('one two');
			expect(eol?.offset).toBe(7);
		}
	});

	it('answers null outside the block', () => {
		const body = 'first\n\nsecond';
		const el = block('second');
		expect(renderedPoint(el, body, lineSpan(body, 2, 2), 3, none)).toBeNull();
		expect(before(el, renderedPoint(el, body, lineSpan(body, 2, 2), 10, none))).toBe('sec');
	});

	it('answers null on the opening fence of a code block', () => {
		const body = 'intro\n\n```js\nconst a\n```';
		const el = block('<code>const a</code>');
		const span = lineSpan(body, 2, 4);
		expect(span).toEqual([7, body.length]);
		expect(renderedPoint(el, body, span, 9, none)).toBeNull();
		expect(before(el, renderedPoint(el, body, span, body.indexOf('const') + 5, none))).toBe(
			'const'
		);
	});
});
