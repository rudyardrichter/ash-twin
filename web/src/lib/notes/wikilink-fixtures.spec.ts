// The fixtures are shared with core/src/links.rs. Only that side checks byte
// ranges, since this parser reads joined block text and has no raw-body offset.

import { describe, expect, it } from 'vitest';

import fixtures from './wikilink-fixtures.json';
import { wikilinkTitles } from './md';

describe('the shared wikilink fixtures', () => {
	it.each(fixtures)('$name', ({ input, links }) => {
		expect(wikilinkTitles(input)).toEqual(links.map((link) => link.title));
	});
});
