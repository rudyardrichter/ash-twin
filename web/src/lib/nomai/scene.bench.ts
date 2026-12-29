import { bench, describe } from 'vitest';

import { makeMarkdown } from '$lib/bench/corpus';
import { branches, trunk } from './scene';

const SEED = '01K5ZQ7M3V8R4T6W9X2Y5B7C1D';
const RECORD = { fixed: 'rudyard\n2026-09-20T14:31:07Z', title: 'Bench Note 00001' };

describe('nomai', () => {
	bench('trunk/title', () => {
		trunk(RECORD, SEED, 704, 44);
	});

	for (const kb of [1, 10]) {
		const body = makeMarkdown(kb * 1024);
		bench(`branches/body_kb/${kb}`, () => {
			branches(RECORD.fixed, body, SEED, 704, 44);
		});
	}
});
