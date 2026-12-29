import { describe, expect, it } from 'vitest';
import { Grammar, type GrammarResult } from './grammar.svelte';

const arm = () => true;
const noArm = () => false;

function feed(g: Grammar, keys: string, canArm = arm): GrammarResult {
	let r: GrammarResult = { type: 'unclaimed', count: null };
	for (const k of keys) r = g.feed(k, canArm);
	return r;
}

describe('grammar', () => {
	it('bare motion, no count', () => {
		const g = new Grammar();
		expect(feed(g, 'j')).toEqual({ type: 'motion', motion: 'j', count: null });
		expect(g.state.at).toBe('idle');
	});

	it('count then motion', () => {
		const g = new Grammar();
		expect(feed(g, '12j')).toEqual({ type: 'motion', motion: 'j', count: 12 });
	});

	it('counts cap at four digits', () => {
		const g = new Grammar();
		expect(feed(g, '123456j')).toEqual({ type: 'motion', motion: 'j', count: 1234 });
	});

	it('0 without a count is no command', () => {
		const g = new Grammar();
		expect(feed(g, '0')).toEqual({ type: 'unclaimed', count: null });
		expect(feed(g, '10j')).toEqual({ type: 'motion', motion: 'j', count: 10 });
	});

	it('doubled operator is linewise; counts multiply (2d3d = 6dd)', () => {
		const g = new Grammar();
		expect(feed(g, 'dd')).toEqual({ type: 'operate', op: 'd', motion: 'line', count: null });
		expect(feed(g, '2d3d')).toEqual({ type: 'operate', op: 'd', motion: 'line', count: 6 });
	});

	it('operator + motion, count folded (2d3w = d6w)', () => {
		const g = new Grammar();
		expect(feed(g, '2d3w')).toEqual({ type: 'operate', op: 'd', motion: 'w', count: 6 });
	});

	it('bare G stays uncounted — null is not 1', () => {
		const g = new Grammar();
		expect(feed(g, 'G')).toEqual({ type: 'motion', motion: 'G', count: null });
		expect(feed(g, 'dG')).toEqual({ type: 'operate', op: 'd', motion: 'G', count: null });
	});

	it('gg through the prefix, with and without count and operator', () => {
		const g = new Grammar();
		expect(feed(g, 'gg')).toEqual({ type: 'motion', motion: 'gg', count: null });
		expect(feed(g, '3gg')).toEqual({ type: 'motion', motion: 'gg', count: 3 });
		expect(feed(g, 'dgg')).toEqual({ type: 'operate', op: 'd', motion: 'gg', count: null });
		expect(feed(g, '2d3gg')).toEqual({ type: 'operate', op: 'd', motion: 'gg', count: 6 });
	});

	it('the leader hands the caller the next key, whatever it is', () => {
		const g = new Grammar();
		expect(g.feed(';', arm)).toEqual({ type: 'pending' });
		expect(g.state.at).toBe('leader');
		expect(g.feed('n', arm)).toEqual({ type: 'leader', key: 'n' });
		expect(g.state.at).toBe('idle');
		expect(feed(g, ';j')).toEqual({ type: 'leader', key: 'j' });
		expect(feed(g, ';3')).toEqual({ type: 'leader', key: '3' });
		expect(feed(g, ';d')).toEqual({ type: 'leader', key: 'd' });
		expect(feed(g, ';g')).toEqual({ type: 'leader', key: 'g' });
		expect(feed(g, ';;')).toEqual({ type: 'leader', key: ';' });
	});

	it('the leader only arms from a bare grammar; anything half-typed swallows it', () => {
		const g = new Grammar();
		expect(feed(g, '3;')).toEqual({ type: 'aborted' });
		expect(feed(g, 'd;')).toEqual({ type: 'aborted' });
		expect(feed(g, 'g;')).toEqual({ type: 'aborted' });
		expect(g.state.at).toBe('idle');
	});

	it('showcmd echoes the armed leader', () => {
		const g = new Grammar();
		g.feed(';', arm);
		expect(g.showcmd).toBe(';');
		g.feed('n', arm);
		expect(g.showcmd).toBe('');
	});

	it('a key that cannot continue the command aborts it, swallowed', () => {
		const g = new Grammar();
		expect(feed(g, 'du')).toEqual({ type: 'aborted' });
		expect(feed(g, 'dy')).toEqual({ type: 'aborted' });
		expect(feed(g, 'gq')).toEqual({ type: 'aborted' });
		expect(feed(g, 'gd')).toEqual({ type: 'aborted' });
		expect(feed(g, 'dgd')).toEqual({ type: 'aborted' });
		expect(g.state.at).toBe('idle');
	});

	it('a digit aborts a g prefix (vim: g3 is not a command)', () => {
		const g = new Grammar();
		expect(feed(g, 'g3')).toEqual({ type: 'aborted' });
		expect(feed(g, 'd g 3'.replace(/ /g, ''))).toEqual({ type: 'aborted' });
	});

	it('M is the middle of the window, with or without an operator, and drops a count', () => {
		const g = new Grammar();
		expect(feed(g, 'M')).toEqual({ type: 'middle', op: null });
		expect(feed(g, '3M')).toEqual({ type: 'middle', op: null });
		expect(feed(g, '2d3M')).toEqual({ type: 'middle', op: 'd' });
		expect(feed(g, 'gM')).toEqual({ type: 'aborted' });
		expect(feed(g, 'dgM')).toEqual({ type: 'aborted' });
		expect(g.state.at).toBe('idle');
	});

	it('H and L are no motions: bare, they reach the caller with their count', () => {
		const g = new Grammar();
		expect(feed(g, 'H')).toEqual({ type: 'unclaimed', count: null });
		expect(feed(g, '3L')).toEqual({ type: 'unclaimed', count: 3 });
		expect(g.state.at).toBe('idle');
	});

	it('an operator or a g prefix before H or L aborts, swallowing the key', () => {
		const g = new Grammar();
		for (const keys of ['dH', 'yL', '2d3L', 'cH', '>L', 'gL', 'dgH']) {
			expect(feed(g, keys), keys).toEqual({ type: 'aborted' });
			expect(g.state.at).toBe('idle');
		}
	});

	it('an unarmable operator key falls through unclaimed, count attached', () => {
		const g = new Grammar();
		expect(feed(g, '2d', noArm)).toEqual({ type: 'unclaimed', count: 2 });
		expect(g.state.at).toBe('idle');
	});

	it('unclaimed keys carry the typed count and die with it', () => {
		const g = new Grammar();
		expect(feed(g, '3u')).toEqual({ type: 'unclaimed', count: 3 });
		expect(g.state.at).toBe('idle');
	});

	it('takeCount consumes the digits and discards the rest (Ctrl-r)', () => {
		const g = new Grammar();
		feed(g, '3');
		expect(g.takeCount()).toBe(3);
		expect(g.state.at).toBe('idle');
		feed(g, '2d4');
		expect(g.takeCount()).toBe(4);
		expect(g.state.at).toBe('idle');
		expect(g.takeCount()).toBe(1);
	});

	it('takeCount reads the count a g prefix already claimed', () => {
		const g = new Grammar();
		feed(g, '2g');
		expect(g.takeCount()).toBe(2);
		feed(g, '2d3g');
		expect(g.takeCount()).toBe(3);
		expect(g.state.at).toBe('idle');
	});

	it('showcmd echoes the command in typed order', () => {
		const g = new Grammar();
		expect(g.showcmd).toBe('');
		feed(g, '2d3');
		expect(g.showcmd).toBe('2d3');
		feed(g, 'g');
		expect(g.showcmd).toBe('2d3g');
		g.clear();
		feed(g, '3g');
		expect(g.showcmd).toBe('3g');
	});
});
