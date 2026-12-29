// The counts and the checks are those of an independent model of the rules. A
// count that differs means that the port or a rule differs from the model.

import { describe, expect, it } from 'vitest';

import { rules } from './rules';
import { run, WEAKER, type Fault, type Flaw, type Sizes } from './testing/search';

const TWO_DEVICES: Sizes = { devices: 2, records: 4, listVersions: 3 };
const TWO_PASSKEYS: Sizes = { ...TWO_DEVICES, passkeys: 2 };

const STATES: [Fault, number][] = [
	['none', 2973],
	['bug', 18730],
	['partial', 15265],
	['link', 102915],
	['linkonly', 65434],
	['script', 6023],
	['forge', 8605],
	['repeat', 47156],
	['pwrap', 43446],
	['pbug', 182136],
	['drift', 65585],
	['cycle', 65585]
];

const STATES_TWO_PASSKEYS: [Fault, number][] = [
	['none', 5319],
	['pwrap', 86223]
];

const CONTROLS: [Exclude<Flaw, ''>, Fault, Sizes, string][] = [
	['noskip', 'bug', TWO_DEVICES, 'S1: D2 is set up, cannot encrypt, and has nothing to do'],
	['nolink', 'bug', TWO_DEVICES, 'S3: D2 cannot read a note under key 2, and no device will ad'],
	['norepair', 'pwrap', TWO_DEVICES, 'S4: a good device encrypts with key 2, and ["C","P"] cannot'],
	[
		'nocurrent',
		'forge',
		TWO_DEVICES,
		'P3: D2 was removed before a note was written under key 3, an'
	],
	[
		'anysigner',
		'forge',
		TWO_DEVICES,
		'P3: D2 was removed before a note was written under key 3, an'
	],
	[
		'lastrecord',
		'repeat',
		TWO_DEVICES,
		'I1: a link goes from key 1 to key 2, which has a later list'
	],
	[
		'noblame',
		'drift',
		{ ...TWO_DEVICES, records: 3 },
		'TURNS: D1 and D2 take turns: key 4 skips key 3, which skippe'
	],
	['writefirst', 'pwrap', TWO_DEVICES, 'S7: D2 wrote a note under key 2, and C cannot open it'],
	['makersent', 'pwrap', TWO_PASSKEYS, 'S7: D1 wrote a note under key 1, and P2 cannot open it']
];

function counts(sizes: Sizes, states: [Fault, number][]) {
	it.each(states)(
		"doesn't find a fault with the fault %s, in %i states",
		(fault, expected) => {
			const result = run({ fault, sizes, rules });
			expect(result.violation).toBeNull();
			expect(result.states).toBe(expected);
		},
		60_000
	);
}

describe('the search of model5.py over rules.ts, at 2 devices and 4 keys', () => {
	counts(TWO_DEVICES, STATES);

	it.each(CONTROLS)(
		'finds a fault with the rule taken out: %s under %s',
		(flaw, fault, sizes, violation) => {
			const result = run({ fault, sizes, flaw, rules: WEAKER[flaw](rules) });
			expect(result.violation).toContain(violation);
		},
		60_000
	);
});

describe('the same search with a second passkey', () => {
	counts(TWO_PASSKEYS, STATES_TWO_PASSKEYS);
});
