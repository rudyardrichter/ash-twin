import type { Note } from './types';

/** The cache relies on the store replacing a note it changes and never mutating one. */
export function perNote<T>(f: (n: Note) => T): (n: Note) => T {
	const made = new WeakMap<Note, T>();
	return (n) => {
		let v = made.get(n);
		if (v === undefined) made.set(n, (v = f(n)));
		return v;
	};
}
