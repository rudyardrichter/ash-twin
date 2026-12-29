import { describe, expect, it } from 'vitest';

import { permalink, permalinkId } from './permalink';

describe('permalink', () => {
	it('round-trips an id through its path', () => {
		expect(permalink('01k7ab3xyz')).toBe('/n/01k7ab3xyz');
		expect(permalinkId(permalink('01k7ab3xyz'))).toBe('01k7ab3xyz');
	});

	it('takes a trailing slash', () => {
		expect(permalinkId('/n/01k7ab3xyz/')).toBe('01k7ab3xyz');
	});

	it.each(['/', '/n', '/n/', '/n/a/b', '/m/n/abc', '/x/n/abc', '/n/%2Fx', '/n/a%2Fb'])(
		'names no note in %s',
		(path) => expect(permalinkId(path)).toBeNull()
	);
});
