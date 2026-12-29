import { describe, expect, it } from 'vitest';

import { safeNext } from './next';

const ORIGIN = 'https://ashtwin.net';

describe('safeNext', () => {
	it('follows a path on this origin, query and hash included', () => {
		expect(safeNext('/m/n/abc?x=1#h', ORIGIN)).toBe('/m/n/abc?x=1#h');
		expect(safeNext('/', ORIGIN)).toBe('/');
	});

	it('returns to the page that connects an app, with its query', () => {
		const page = '/authorize?client_id=https%3A%2F%2Fapp.example%2Fid&state=a%2Bb';
		expect(safeNext(page, ORIGIN)).toBe(page);
	});

	it.each([
		null,
		'',
		'm/notes',
		'https://evil.example/',
		'//evil.example/',
		'/\\evil.example/',
		'javascript:alert(1)'
	])('falls back to / for %s', (raw) => {
		expect(safeNext(raw, ORIGIN)).toBe('/');
	});

	it('never returns to a sign-in page', () => {
		expect(safeNext('/login?next=/x', ORIGIN)).toBe('/');
		expect(safeNext('/invite/', ORIGIN)).toBe('/');
	});
});
