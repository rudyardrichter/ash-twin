import { describe, expect, it } from 'vitest';

import {
	branches,
	GLYPH_COUNT,
	glyphIndex,
	spelled,
	trunk,
	type Record,
	type Thread
} from './scene';

const SEED = '01K5ZQ7M3V8R4T6W9X2Y5B7C1D';
const FIXED = 'rudyard\n2026-09-20T14:31:07Z';
const BODY =
	'Fog pools in the saddle before dawn. The ridge path is gone by eight. We wait it out at the hut; the stove ticks.';

const at = (t: Thread) => t.glyphs.map((g) => [g.ox, g.oy]);
const rec = (title: string, fixed = FIXED): Record => ({ fixed, title });
const scene = (r: Record, body: string, seed: string, w: number, h: number) => ({
	trunk: trunk(r, seed, w, h),
	branches: branches(r.fixed, body, seed, w, h)
});

describe('glyphIndex', () => {
	it('gives a character one glyph, whatever its case', () => {
		for (const c of 'abcxyz09') {
			expect(glyphIndex(c)).toBe(glyphIndex(c.toUpperCase()));
			expect(glyphIndex(c)).toBeGreaterThanOrEqual(0);
			expect(glyphIndex(c)).toBeLessThan(GLYPH_COUNT);
		}
		expect(glyphIndex('+')).toBe(glyphIndex('+'));
	});
});

describe('spelled', () => {
	it('writes nothing for a record with nothing in it', () => {
		expect(spelled(rec('   ', ''))).toBe('');
	});

	it("writes an untitled note's fixed part, so titling it only appends", () => {
		const untitled = spelled(rec(''));
		expect(atob(untitled)).toBe(`${FIXED}\n`);
		const whole = Math.floor(untitled.length / 4) * 4 - 4;
		expect(spelled(rec('a title')).slice(0, whole)).toBe(untitled.slice(0, whole));
	});

	it('spells the fixed part before the title, in base64', () => {
		expect(atob(spelled(rec('a title')))).toBe(`${FIXED}\na title`);
		expect(atob(spelled(rec('a title', '')))).toBe('a title');
	});
});

describe('trunk and branches', () => {
	it('is the same for the same note', () => {
		const a = scene(rec('the fog'), BODY, SEED, 600, 44);
		const b = scene(rec('the fog'), BODY, SEED, 600, 44);
		expect(at(a.trunk)).toEqual(at(b.trunk));
		expect(a.branches.map(at)).toEqual(b.branches.map(at));
	});

	it('writes one trunk glyph per spelled character, chained', () => {
		const s = scene(rec('the fog'), '', SEED, 600, 44);
		expect(s.trunk.glyphs.length).toBe(spelled(rec('the fog')).length);
		expect(s.trunk.links.length).toBe(s.trunk.glyphs.length - 1);
	});

	it("doesn't move a laid glyph when the title is typed on", () => {
		const short = scene(rec('the fog on'), BODY, SEED, 600, 44);
		const long = scene(rec('the fog on the ridge'), BODY, SEED, 600, 44);
		const a = spelled(rec('the fog on'));
		const b = spelled(rec('the fog on the ridge'));
		let common = 0;
		while (a[common] === b[common]) common++;
		expect(common).toBeGreaterThan(20);
		expect(at(long.trunk).slice(0, common)).toEqual(at(short.trunk).slice(0, common));
		expect(long.branches.map(at)).toEqual(short.branches.map(at));
	});

	it('branches the body off the fixed part, and not at all without one', () => {
		expect(scene(rec('the fog'), BODY, SEED, 600, 44).branches.length).toBeGreaterThan(0);
		expect(scene(rec('the fog', ''), BODY, SEED, 600, 44).branches).toEqual([]);
	});

	it('ties every branch to a glyph that is drawn', () => {
		const s = scene(rec('the fog'), BODY, SEED, 600, 44);
		const drawn = s.trunk.glyphs.flatMap((g) => g.verts);
		for (const b of s.branches) {
			expect(drawn).toContainEqual(b.tie!.pa);
			drawn.push(...b.glyphs.flatMap((g) => g.verts));
		}
	});

	it("doesn't move any branch for a blank line above the body", () => {
		const s = scene(rec('the fog'), BODY, SEED, 600, 44);
		expect(scene(rec('the fog'), `\n\n${BODY}`, SEED, 600, 44).branches.map(at)).toEqual(
			s.branches.map(at)
		);
	});

	it("doesn't move any earlier branch when a sentence is added", () => {
		const before = scene(rec('the fog'), BODY, SEED, 600, 44);
		const after = scene(rec('the fog'), `${BODY} Then the sun.`, SEED, 600, 44);
		expect(after.branches.slice(0, before.branches.length).map(at)).toEqual(
			before.branches.map(at)
		);
	});

	it("doesn't move any writing as a wide band widens", () => {
		const narrow = scene(rec('the fog'), BODY, SEED, 600, 44);
		const wide = scene(rec('the fog'), BODY, SEED, 900, 44);
		expect(at(wide.trunk)).toEqual(at(narrow.trunk));
		expect(wide.branches.map(at)).toEqual(narrow.branches.map(at));
	});

	it('keeps the pole off the right border of a narrow band', () => {
		const narrow = scene(rec('the fog'), '', SEED, 300, 44);
		const wide = scene(rec('the fog'), '', SEED, 400, 44);
		for (const [i, [x, y]] of at(wide.trunk).entries()) {
			expect(x).toBeCloseTo(narrow.trunk.glyphs[i]!.ox + 100, 6);
			expect(y).toBeCloseTo(narrow.trunk.glyphs[i]!.oy, 6);
		}
	});

	it('turns two notes to different slices of the spiral', () => {
		const a = scene(rec('the fog'), '', SEED, 600, 44);
		const b = scene(rec('the fog'), '', '01K5ZQ7M3V8R4T6W9X2Y5B7C1E', 600, 44);
		expect(at(a.trunk)).not.toEqual(at(b.trunk));
	});
});
