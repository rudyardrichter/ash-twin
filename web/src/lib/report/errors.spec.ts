import { beforeEach, expect, it, vi } from 'vitest';

import { clip } from './clip';
import { recentErrors, recordError } from './errors';

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));

const last = () => recentErrors().at(-1)!;

it('keeps what the app said and where, without the quoted text', () => {
	const err = new Error('a note titled "my "secret" plan" already exists');
	err.stack = [
		`Error: ${err.message}`,
		'    at save (https://ashtwin.net/_app/immutable/chunks/a.js:3:14)',
		'step@https://ashtwin.net/_app/immutable/chunks/b.js:1:2'
	].join('\n');
	recordError("couldn't save title", err);
	expect(last()).toMatchObject({
		said: "couldn't save title",
		message: 'Error: a note titled "…" already exists',
		stack: [
			'at save (https://ashtwin.net/_app/immutable/chunks/a.js:3:14)',
			'step@https://ashtwin.net/_app/immutable/chunks/b.js:1:2'
		]
	});
});

it('does not keep a thrown value that is not an error', () => {
	recordError('it failed', 'my secret plan');
	expect(last().message).toBe('string');
});

it.each([
	['a cut', `${'a'.repeat(4)}😀`, 5, 'aaaa'],
	['no cut', 'a😀', 3, 'a😀']
])('keeps no half of an emoji after %s', (_, text, max, kept) => {
	expect(clip(text, max)).toBe(kept);
});

it('keeps the last ten', () => {
	for (let i = 0; i < 12; i++) recordError('it failed', new Error(`e${i}`));
	const messages = recentErrors().map((e) => e.message);
	expect(messages).toHaveLength(10);
	expect(messages[0]).toBe('Error: e2');
});
