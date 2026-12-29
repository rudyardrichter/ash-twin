import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';

import TakenLine from './TakenLine.svelte';

const holder = { title: 'Tidepools', id: 'n-mira', owner: 'u-mira' };
const noop = () => {};
let app: Record<string, unknown> | null = null;
let target: HTMLElement | null = null;

function line(lasting: boolean): string {
	target = document.createElement('div');
	document.body.append(target);
	app = mount(TakenLine, {
		target,
		props: { holder, lasting, canLink: true, onopen: noop, onlink: noop, onchoose: noop }
	});
	flushSync();
	return target.textContent!.replace(/\s+/g, ' ').trim();
}

afterEach(() => {
	if (app) void unmount(app);
	app = null;
	target?.remove();
});

describe('the taken line', () => {
	it('spaces its separators like any inline action row', () => {
		expect(line(false)).toBe('Tidepools is already your page. link to it · choose another title');
	});

	it('reads the note’s standing when reopened', () => {
		expect(line(true)).toBe(
			'titled Tidepools, which is already your page · link to it · choose another title'
		);
	});
});
