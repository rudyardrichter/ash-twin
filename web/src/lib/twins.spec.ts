import { describe, expect, it } from 'vitest';

import { ash, ember, EMBER_X, HALF, idle, LOOP, STILL, TURN, twinsAt } from './twins';

const everySecond = Array.from({ length: LOOP }, (_, t) => t);

describe('the twins', () => {
	it('start each loop as the logo, with the column still inside Ash', () => {
		const s = twinsAt(30);
		expect([s.ashR, s.emberR, s.opacity]).toEqual([ash.r, ember.r, 1]);
		expect(s.to).toBeLessThan(s.ashR);
	});

	it('hold still as the favicon: full sand, the column across and straight, centered', () => {
		expect([STILL.ashR, STILL.emberR]).toEqual([ash.r, ember.r]);
		expect(STILL.from).toBeLessThan(STILL.ashR);
		expect(STILL.to).toBeGreaterThan(EMBER_X - STILL.emberR);
		expect(STILL.pivot + STILL.ashR).toBeCloseTo(EMBER_X + STILL.emberR - STILL.pivot, 9);
		const ys = [...STILL.column.matchAll(/,(-?[\d.]+)/g)].map((m) => Number(m[1]));
		expect(ys.slice(3).reverse()).toEqual(ys.slice(0, 3).map((y) => -y));
	});

	it('move sand without making or losing any, and leave Ash at 70%', () => {
		for (const t of everySecond) {
			const s = twinsAt(t);
			expect(s.ashR ** 2 + s.emberR ** 2).toBeCloseTo(ash.r ** 2 + ember.r ** 2, 6);
		}
		expect(twinsAt(21 * 60).ashR).toBeCloseTo(ash.r * 0.7, 6);
	});

	it('let go of Ash by the last minute, so the column shows nowhere outside Ember', () => {
		const s = twinsAt(21 * 60 + 30);
		expect(s.from).toBeGreaterThan(EMBER_X - s.emberR);
	});

	it('stay inside their box at every turn', () => {
		for (const t of everySecond) {
			const s = twinsAt(t);
			expect(s.pivot + s.ashR).toBeLessThanOrEqual(HALF);
			expect(EMBER_X - s.pivot + s.emberR).toBeLessThanOrEqual(HALF);
		}
	});

	it('turn a whole number of times per loop', () => {
		expect(LOOP % TURN).toBe(0);
	});

	it('only need every frame in short windows, and never sleep into one', () => {
		expect(everySecond.filter((t) => idle(t) === 0)).toHaveLength(2 + 2 + 8 + 8);
		for (const t of everySecond) {
			for (let k = 1; k < idle(t); k++) expect(idle((t + k) % LOOP)).toBeGreaterThan(0);
		}
	});
});
