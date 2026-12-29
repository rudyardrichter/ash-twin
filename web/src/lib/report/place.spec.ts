import { expect, it } from 'vitest';

import { placeCard } from './place';

const card = { width: 400, height: 300 };
const view = { width: 1200, height: 800 };
const ring = (left: number, top: number, width: number, height: number) => ({
	left,
	top,
	width,
	height
});

it.each([
	['below', ring(100, 100, 80, 20), { left: 100, top: 132 }],
	['above, at the foot of the page', ring(100, 700, 80, 20), { left: 100, top: 388 }],
	['to the right of a tall part', ring(0, 0, 56, 800), { left: 68, top: 8 }],
	['to the left of a tall part', ring(900, 0, 300, 800), { left: 488, top: 8 }],
	['in the corner, over a part that fills the page', ring(0, 0, 1200, 800), { left: 792, top: 492 }]
])('puts the form %s', (_, at, expected) => {
	expect(placeCard(at, card, view)).toEqual(expected);
});

it('keeps the form on a phone screen', () => {
	const phone = { width: 390, height: 500 };
	const { left, top } = placeCard(ring(0, 200, 390, 40), { width: 374, height: 420 }, phone);
	expect(left).toBe(8);
	expect(top).toBe(72);
});
