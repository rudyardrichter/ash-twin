import type { Motion, Operator, OperatorMotion } from './motions';

const MOTIONS: Record<string, Motion> = {
	j: 'j',
	k: 'k',
	w: 'w',
	b: 'b',
	e: 'e',
	G: 'G',
	'%': '%'
};

const OPERATORS: Record<string, Operator> = { d: 'd', y: 'y', c: 'c', '>': '>', '<': '<' };

const MAX_COUNT_DIGITS = 4;

const mulCount = (a: number | null, b: number | null): number | null =>
	a === null && b === null ? null : (a ?? 1) * (b ?? 1);

/** `count` is the count typed before the operator or `g`. A null count isn't
    1: bare `G` goes to the bottom, `1G` to the first stop. */
export type GrammarState =
	| { at: 'idle' }
	| { at: 'count'; digits: string }
	| { at: 'g'; count: number | null }
	| { at: 'leader' }
	| { at: 'operator'; op: Operator; count: number | null; digits: string }
	| { at: 'operatorG'; op: Operator; count: number | null; motionCount: number | null };

/**
 * `aborted` drops the half-typed command and the key too, so `du` doesn't
 * undo. `middle` is `M`, which only the caller can resolve against the DOM.
 */
export type GrammarResult =
	| { type: 'pending' }
	| { type: 'aborted' }
	| { type: 'leader'; key: string }
	| { type: 'motion'; motion: Motion; count: number | null }
	| { type: 'operate'; op: Operator; motion: OperatorMotion; count: number | null }
	| { type: 'middle'; op: Operator | null }
	| { type: 'unclaimed'; count: number | null };

export class Grammar {
	state = $state<GrammarState>({ at: 'idle' });

	get showcmd(): string {
		const s = this.state;
		switch (s.at) {
			case 'idle':
				return '';
			case 'count':
				return s.digits;
			case 'g':
				return `${s.count ?? ''}g`;
			case 'leader':
				return ';';
			case 'operator':
				return `${s.count ?? ''}${s.op}${s.digits}`;
			case 'operatorG':
				return `${s.count ?? ''}${s.op}${s.motionCount ?? ''}g`;
		}
	}

	clear() {
		if (this.state.at !== 'idle') this.state = { at: 'idle' };
	}

	/** A count typed before an operator is dropped with it: `2d3` gives 3, `2d` 1. */
	takeCount(): number {
		const s = this.state;
		const n =
			s.at === 'count' || s.at === 'operator'
				? s.digits
					? parseInt(s.digits, 10)
					: null
				: s.at === 'g'
					? s.count
					: s.at === 'operatorG'
						? s.motionCount
						: null;
		this.clear();
		return n ?? 1;
	}

	/**
	 * As in vim, a key that can't continue the command aborts it and isn't run
	 * as itself.
	 */
	feed(key: string, canArm: (op: Operator) => boolean): GrammarResult {
		const s = this.state;

		// first, so a leader command can use a key that vim binds
		if (s.at === 'leader') {
			this.clear();
			return { type: 'leader', key };
		}
		if (key === ';') {
			if (s.at !== 'idle') {
				this.clear();
				return { type: 'aborted' };
			}
			this.state = { at: 'leader' };
			return { type: 'pending' };
		}

		if (
			/^[1-9]$/.test(key) ||
			(key === '0' && (s.at === 'count' || (s.at === 'operator' && s.digits !== '')))
		) {
			if (s.at === 'g' || s.at === 'operatorG') {
				this.clear();
				return { type: 'aborted' };
			}
			if (s.at === 'idle') this.state = { at: 'count', digits: key };
			else if (s.digits.length < MAX_COUNT_DIGITS) s.digits += key;
			return { type: 'pending' };
		}

		if (key === 'g') {
			switch (s.at) {
				case 'idle':
					this.state = { at: 'g', count: null };
					return { type: 'pending' };
				case 'count':
					this.state = { at: 'g', count: parseInt(s.digits, 10) };
					return { type: 'pending' };
				case 'operator':
					this.state = {
						at: 'operatorG',
						op: s.op,
						count: s.count,
						motionCount: s.digits ? parseInt(s.digits, 10) : null
					};
					return { type: 'pending' };
				case 'g': {
					const count = s.count;
					this.clear();
					return { type: 'motion', motion: 'gg', count };
				}
				case 'operatorG': {
					const count = mulCount(s.count, s.motionCount);
					this.clear();
					return { type: 'operate', op: s.op, motion: 'gg', count };
				}
			}
		}

		// `M` ignores a count, as in vim
		if (key === 'M' && s.at !== 'g' && s.at !== 'operatorG') {
			const op = s.at === 'operator' ? s.op : null;
			this.clear();
			return { type: 'middle', op };
		}

		const motion = MOTIONS[key] ?? null;

		if (s.at === 'operator') {
			const { op, count } = s;
			const m: OperatorMotion | null = key === op ? 'line' : motion;
			const n = mulCount(count, s.digits ? parseInt(s.digits, 10) : null);
			this.clear();
			return m ? { type: 'operate', op, motion: m, count: n } : { type: 'aborted' };
		}

		if (s.at === 'g' || s.at === 'operatorG') {
			this.clear();
			return { type: 'aborted' };
		}

		const count = s.at === 'count' ? parseInt(s.digits, 10) : null;
		const op = OPERATORS[key];
		if (op && canArm(op)) {
			this.state = { at: 'operator', op, count, digits: '' };
			return { type: 'pending' };
		}

		this.clear();
		if (motion) return { type: 'motion', motion, count };
		return { type: 'unclaimed', count };
	}
}
