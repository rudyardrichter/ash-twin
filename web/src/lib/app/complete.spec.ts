import { describe, expect, it } from 'vitest';

import type { Note } from '$lib/notes/types';

import { boostAt, titleOptions } from './complete';
import { linkTargets } from './link-complete';

const DAY = 86_400_000;
const NOW = Date.parse('2026-08-03T12:00:00Z');
const ago = (ms: number) => NOW - ms;

describe('boostAt', () => {
	it('drops a bucket at each bound, which is exclusive', () => {
		expect(boostAt(ago(DAY - 1), NOW)).toBe(8);
		expect(boostAt(ago(DAY), NOW)).toBe(4);
		expect(boostAt(ago(7 * DAY - 1), NOW)).toBe(4);
		expect(boostAt(ago(7 * DAY), NOW)).toBe(2);
		expect(boostAt(ago(30 * DAY - 1), NOW)).toBe(2);
		expect(boostAt(ago(30 * DAY), NOW)).toBe(0);
	});

	it('a timestamp in the future is clock skew, so it ranks as now', () => {
		expect(boostAt(ago(-5 * DAY), NOW)).toBe(8);
	});

	it('an unparseable timestamp ranks last rather than throwing', () => {
		expect(boostAt(Date.parse(''), NOW)).toBe(0);
		expect(boostAt(Date.parse('yesterday'), NOW)).toBe(0);
	});
});

describe('titleOptions', () => {
	const note = (title: string): Note => ({
		id: title,
		title,
		body: '',
		tags: [],
		created_at: '',
		updated_at: ''
	});
	const targets = linkTargets([note('Evergreen notes')], '', NOW);
	const rows = (query: string, newTitle?: boolean) =>
		titleOptions(
			targets,
			NOW,
			newTitle
		)(query).options.map((o) => (o.detail === 'new' ? `${o.label} (new)` : o.label));

	it('only lists notes without the option', () => {
		expect(rows('Ever')).toEqual(['Evergreen notes']);
		expect(rows('Zqxv')).toEqual([]);
	});

	it('adds the typed title last, marked new, unless it names a listed note', () => {
		expect(rows('Ever', true)).toEqual(['Evergreen notes', 'Ever (new)']);
		expect(rows('Zqxv new', true)).toEqual(['Zqxv new (new)']);
		expect(rows('evergreen notes', true)).toEqual(['Evergreen notes']);
	});
});
