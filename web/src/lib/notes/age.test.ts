import { describe, it, expect } from 'vitest';
import { age } from './age';

const now = Date.parse('2026-07-15T14:00:00');

describe('age', () => {
	it('shows 24h wall-clock time for edits earlier today', () => {
		expect(age('2026-07-15T10:30:00', now)).toBe('10:30');
	});

	it('zero-pads hours and minutes', () => {
		expect(age('2026-07-15T09:05:00', now)).toBe('09:05');
		expect(age('2026-07-15T00:00:00', now)).toBe('00:00');
	});

	it("never says 'today' for a sub-24h edit on the previous calendar day", () => {
		expect(age('2026-07-14T23:00:00', now)).toBe('1d');
	});

	it('counts whole days for older edits', () => {
		expect(age('2026-07-14T10:00:00', now)).toBe('1d');
		expect(age('2026-07-09T10:00:00', now)).toBe('6d');
	});

	it('shows the local calendar date past a week', () => {
		expect(age('2026-07-08T10:00:00', now)).toBe('2026-07-08');
		expect(age('2026-06-10T10:00:00', now)).toBe('2026-06-10');
	});

	it('zero-pads month and day, and keeps the note year', () => {
		expect(age('2026-01-05T10:00:00', now)).toBe('2026-01-05');
		expect(age('2025-12-31T10:00:00', now)).toBe('2025-12-31');
	});

	// Production only passes 'Z' stamps, and the naive stamps above would pass
	// against a UTC implementation.
	it('dates a Z-form stamp by the local day, not the UTC one', () => {
		const tz = process.env.TZ;
		try {
			process.env.TZ = 'America/Los_Angeles';
			expect(age('2026-01-01T03:00:00Z', now)).toBe('2025-12-31');
			process.env.TZ = 'Europe/Berlin';
			expect(age('2026-01-01T03:00:00Z', now)).toBe('2026-01-01');
		} finally {
			process.env.TZ = tz;
		}
	});

	it("clamps a stamp from a device running ahead of ours, rather than showing '-1d'", () => {
		expect(age('2026-07-16T10:00:00', now)).toBe('0d');
		expect(age('2026-08-15T10:00:00', now)).toBe('0d');
	});
});
