import type { Splice } from './format';
import { FENCE_RE, oddTicks } from './md';

const OPEN_AFTER = /[\s\p{P}]/u;

const caretAt = (at: number, insert: string, caret: number): Splice => ({
	from: at,
	to: at,
	insert,
	anchor: caret,
	head: caret
});

/** `line` is the caret's line, and the edit's offsets are into it. `first` is
    the open block's first line. */
export function pairTyped(line: string, at: number, typed: string, first: string): Splice | null {
	const code = () => FENCE_RE.test(first) || oddTicks(line.slice(0, at));
	if (typed === '[') {
		const after = line[at];
		const opens =
			line[at - 1] === '[' &&
			(after === undefined || OPEN_AFTER.test(after)) &&
			!line.startsWith(']]', at) &&
			!code();
		return opens ? caretAt(at, '[]]', at + 1) : null;
	}
	if (typed === ']' && line[at] === ']') {
		const open = line.lastIndexOf('[[', at - 2);
		const inLink = open >= 0 && !line.slice(open + 2, at).includes(']]') && !code();
		return inLink ? caretAt(at, '', at + 1) : null;
	}
	return null;
}

/** Backspace in an empty pair `[[|]]` deletes one `[` and the `]]`. `text`
    can be any text around the caret, and the edit's offsets are into it. */
export function pairBackspace(text: string, at: number): Splice | null {
	if (at < 2 || text.slice(at - 2, at + 2) !== '[[]]') return null;
	return { from: at - 1, to: at + 2, insert: '', anchor: at - 1, head: at - 1 };
}
