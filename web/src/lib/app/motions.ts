// Stack-mode vim motions over the visible cursor stops (md.cursorTargets).
// No runes, DOM or store.
//
// A null count means none was typed. gg and G read a count as an absolute
// stop number, so 1G and a bare G must stay distinct.

export interface Stop {
	depth: number;
}

export type Motion = 'j' | 'k' | 'w' | 'b' | 'e' | 'gg' | 'G' | '%';
export type Operator = 'd' | 'y' | 'c' | '>' | '<';
/** `'line'` is the operator doubled (dd, yy, cc). */
export type OperatorMotion = Motion | 'line';

/** Inclusive range of stop indices. */
export interface StopRange {
	from: number;
	to: number;
}

const FLAT: Stop = { depth: 0 };

/** A query pane's rows, as stops. w, e and % act as j there, and b as k. */
export function flatStops(n: number): Stop[] {
	return Array.from({ length: n }, () => FLAT);
}

function subtreeEnd(targets: readonly Stop[], i: number): number {
	const depth = targets[i]!.depth;
	let n = i;
	while (n + 1 < targets.length && targets[n + 1]!.depth > depth) n++;
	return n;
}

function nextStart(targets: readonly Stop[], i: number): number | null {
	const depth = targets[i]!.depth;
	for (let n = i + 1; n < targets.length; n++) if (targets[n]!.depth <= depth) return n;
	return null;
}

function prevStart(targets: readonly Stop[], i: number): number | null {
	const depth = targets[i]!.depth;
	for (let n = i - 1; n >= 0; n--) if (targets[n]!.depth <= depth) return n;
	return null;
}

function endTarget(targets: readonly Stop[], i: number): number {
	const end = subtreeEnd(targets, i);
	if (end > i) return end;
	if (i + 1 < targets.length) return subtreeEnd(targets, i + 1);
	return i;
}

function matchTarget(targets: readonly Stop[], i: number): number {
	const end = subtreeEnd(targets, i);
	if (end > i) return end;
	const depth = targets[i]!.depth;
	for (let n = i - 1; n >= 0; n--) if (targets[n]!.depth < depth) return n;
	return Math.min(i + 1, targets.length - 1);
}

export function motionTarget(
	targets: readonly Stop[],
	cur: number,
	motion: Motion,
	count: number | null
): number {
	if (!targets.length) return 0;
	const last = targets.length - 1;
	const clamp = (n: number) => Math.max(0, Math.min(n, last));
	const n = count ?? 1;
	// no motion moves further when repeated past the buffer's length, so
	// `9999w` is O(stops)
	const reps = Math.min(n, targets.length);
	let i = clamp(cur);
	switch (motion) {
		case 'j':
			return clamp(i + n);
		case 'k':
			return clamp(i - n);
		case 'gg':
			return clamp(count !== null ? count - 1 : 0);
		case 'G':
			return clamp(count !== null ? count - 1 : last);
		case '%':
			return matchTarget(targets, i);
		case 'w':
			for (let r = 0; r < reps; r++) i = nextStart(targets, i) ?? last;
			return i;
		case 'b':
			for (let r = 0; r < reps; r++) i = prevStart(targets, i) ?? 0;
			return i;
		case 'e':
			for (let r = 0; r < reps; r++) i = endTarget(targets, i);
			return i;
	}
}

/**
 * Null when j, k, b or % can't move, which aborts the operator as in vim:
 * `dj` on the last stop does nothing rather than act like `dd`.
 */
export function operatorRange(
	targets: readonly Stop[],
	cur: number,
	motion: OperatorMotion,
	count: number | null
): StopRange | null {
	if (!targets.length) return null;
	const last = targets.length - 1;
	cur = Math.max(0, Math.min(cur, last));
	const n = count ?? 1;
	switch (motion) {
		case 'line':
			return { from: cur, to: Math.min(cur + n - 1, last) };
		case 'j':
			return cur === last ? null : { from: cur, to: Math.min(cur + n, last) };
		case 'k':
			return cur === 0 ? null : { from: Math.max(cur - n, 0), to: cur };
		case 'w': {
			let i = cur;
			for (let r = 0; r < Math.min(n, targets.length); r++) {
				const next = nextStart(targets, i);
				if (next === null) return { from: cur, to: last };
				i = next;
			}
			return { from: cur, to: Math.max(cur, i - 1) };
		}
		case 'b': {
			const t = motionTarget(targets, cur, 'b', count);
			return t < cur ? { from: t, to: cur - 1 } : null;
		}
		case 'e':
			return { from: cur, to: motionTarget(targets, cur, 'e', count) };
		case 'gg':
		case 'G':
		case '%': {
			const t = motionTarget(targets, cur, motion, count);
			if (motion === '%' && t === cur) return null;
			return { from: Math.min(t, cur), to: Math.max(t, cur) };
		}
	}
}
