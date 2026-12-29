import { bench, describe } from 'vitest';

import { codeKey, kindAt, tableKey } from './block-keys';
import { pairTyped } from './link-pair';

describe('block-keys', () => {
	for (const rows of [20, 200]) {
		const row = (r: number) => `| cell ${r} a | cell ${r} b | cell ${r} c | cell ${r} d |`;
		const table = [
			row(0),
			'| --- | --- | --- | --- |',
			...Array.from({ length: rows }, (_, r) => row(r + 1))
		].join('\n');
		const mid = table.length >> 1;

		bench(`tab/table/${rows}`, () => {
			kindAt(table);
			tableKey(table, mid, 'tab');
		});

		bench(`enter/table_last_row/${rows}`, () => {
			kindAt(table);
			tableKey(table, table.length - 1, 'enter');
		});
	}

	const code = [
		'```ts',
		...Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`),
		'```'
	].join('\n');

	bench('tab/code_all_lines/200', () => {
		kindAt(code);
		codeKey(code, 6, code.length - 4, false);
	});

	const line =
		'plain **strong** text with a [[Bench Note 00001]] link and more words '.repeat(8) + '[';

	bench('pair/typed_bracket', () => {
		pairTyped(line, line.length, '[', line);
	});
});
