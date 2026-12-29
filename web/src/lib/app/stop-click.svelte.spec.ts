import { afterEach, describe, expect, it } from 'vitest';

import { clickedStop } from './stop-click';

const roots: HTMLElement[] = [];

function target(html: string, sel: string): Element {
	const root = document.createElement('div');
	root.className = 'body';
	root.innerHTML = html;
	document.body.append(root);
	roots.push(root);
	const el = sel === ':root' ? root : root.querySelector(sel);
	if (!el) throw new Error(`no ${sel} in fixture`);
	return el;
}

/** Shaped as NotePane's listItems snippet nests them. */
const NESTED_LIST = `
	<ul>
		<li class="parent">
			<span class="lt" data-stop="4"><span class="ltx">parent</span></span>
			<button type="button" class="foldcount">2</button>
			<ul>
				<li><span class="lt" data-stop="5"><span class="ltx">first child</span></span></li>
				<li><span class="lt" data-stop="6"><span class="ltx">second child</span></span></li>
			</ul>
		</li>
	</ul>`;

afterEach(() => {
	roots.splice(0).forEach((r) => r.remove());
});

describe('clickedStop', () => {
	it('takes the stop of the enclosing block', () => {
		expect(clickedStop(target('<p data-stop="3">text <em>emph</em></p>', 'em'))).toBe(3);
	});

	it('takes the stop element itself', () => {
		expect(clickedStop(target('<pre data-stop="1"><code>x</code></pre>', 'pre'))).toBe(1);
		expect(clickedStop(target('<hr data-stop="0" />', 'hr'))).toBe(0);
	});

	it('resolves a child item to the child, not its parent', () => {
		expect(clickedStop(target(NESTED_LIST, '.lt[data-stop="6"] .ltx'))).toBe(6);
	});

	it("resolves an item's blank area to that item's own stop", () => {
		expect(clickedStop(target(NESTED_LIST, 'li li'))).toBe(5);
	});

	it('resolves a parent item with children to the parent, not a child', () => {
		expect(clickedStop(target(NESTED_LIST, 'li.parent'))).toBe(4);
	});

	it("resolves the nested list's indent gutter to the enclosing parent", () => {
		expect(clickedStop(target(NESTED_LIST, 'ul ul'))).toBe(4);
	});

	it('is null outside any stop', () => {
		expect(clickedStop(target('<p data-stop="2">text</p>', ':root'))).toBeNull();
		expect(
			clickedStop(
				target('<div class="tagrow"><span>x</span></div><p data-stop="2">t</p>', '.tagrow')
			)
		).toBeNull();
	});

	it('is null, not NaN, for a list item whose text span carries no stop', () => {
		expect(clickedStop(target('<ul><li><span class="lt">x</span></li></ul>', 'li'))).toBeNull();
	});

	it('never borrows a stop from a descendant item', () => {
		const li = target(
			'<ul><li><ul><li><span class="lt" data-stop="9">y</span></li></ul></li></ul>',
			'li'
		);
		expect(clickedStop(li)).toBeNull();
	});
});
