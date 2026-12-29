import { describe, expect, it } from 'vitest';

import { besideText, GUTTER, type Beside, type Box } from './tour-place';

const box = (left: number, top: number, right: number, bottom: number): Box => ({
	left,
	top,
	right,
	bottom
});

function pane(ends: number[], para = box(770, 250, 1300, 268)): Beside {
	const lines = ends.map((r, i) => box(790, 100 + 23 * i, r, 118 + 23 * i));
	return {
		anchor: lines[0]!,
		text: [...lines, para],
		end: para.bottom,
		checklist: 100,
		pane: box(750, 0, 1440, 900),
		card: { width: 260, height: 110 },
		view: { width: 1440, height: 900 }
	};
}

const covers = (g: Beside, at: { top: number; left: number }) =>
	g.text.some(
		(r) =>
			r.left < at.left + g.card.width &&
			r.right > at.left &&
			r.top < at.top + g.card.height &&
			r.bottom > at.top
	);

describe('besideText', () => {
	it('sits right of item 1 when the lines beside the card leave room', () => {
		const g = pane([1100, 1000, 1090, 1050, 1060, 980]);
		const at = besideText(g);
		expect(at.left).toBe(1114);
		expect(at.top).toBe(98);
		expect(covers(g, at)).toBe(false);
	});

	it('clears the longest line the card spans, not only the anchor', () => {
		const g = pane([900, 1000, 1120, 950, 960, 980]);
		const at = besideText(g);
		expect(at.left).toBe(1130);
		expect(covers(g, at)).toBe(false);
	});

	it("goes below the last block, past the paragraph, when a spanned line doesn't leave room", () => {
		const g = pane([1100, 1000, 1290, 1050, 1060, 980]);
		const at = besideText(g);
		expect(at.top).toBe(278);
		expect(covers(g, at)).toBe(false);
	});

	it('goes above the checklist when below runs off the window', () => {
		const g = {
			...pane([1100, 1000, 1290, 1050, 1060, 980]),
			end: 850,
			checklist: 400
		};
		expect(besideText(g).top).toBe(400 - 10 - 110);
	});

	it('keeps the card in the window', () => {
		const g = pane([1100, 1000, 1290, 1050, 1060, 980]);
		const at = besideText({ ...g, view: { width: 1440, height: 300 }, checklist: 20 });
		expect(at.top).toBe(GUTTER);
	});
});
