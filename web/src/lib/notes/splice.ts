export function splitsPair(s: string, i: number): boolean {
	if (i <= 0 || i >= s.length) return false;
	const hi = s.charCodeAt(i - 1);
	const lo = s.charCodeAt(i);
	return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

/**
 * Indices are UTF-16 code units, as Y.Text counts them in JS. A boundary
 * must not split a surrogate pair in either string, since the server's yrs
 * doc stores UTF-8 and can't encode an item with a lone surrogate half.
 */
export function diffSplice(old: string, next: string): { at: number; del: number; insert: string } {
	let prefix = 0;
	const max = Math.min(old.length, next.length);
	while (prefix < max && old.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
	while (prefix > 0 && (splitsPair(old, prefix) || splitsPair(next, prefix))) prefix--;
	let suffix = 0;
	const limit = max - prefix;
	while (
		suffix < limit &&
		old.charCodeAt(old.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
	)
		suffix++;
	while (
		suffix > 0 &&
		(splitsPair(old, old.length - suffix) || splitsPair(next, next.length - suffix))
	)
		suffix--;
	return {
		at: prefix,
		del: old.length - prefix - suffix,
		insert: next.slice(prefix, next.length - suffix)
	};
}

/** Whether `text` is `head`, then any text, then `tail`. */
export function fitsAround(text: string, head: string, tail: string): boolean {
	const inner = text.length - tail.length;
	// `startsWith` and `endsWith` take about 100 times as long on a body of 100 KB.
	return inner >= head.length && text.slice(0, head.length) === head && text.slice(inner) === tail;
}
