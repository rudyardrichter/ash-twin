#!/usr/bin/env node
// Every literal font size in web/src must multiply by one size dial
// (tokens.css), or it doesn't change with the user's size setting. `em`, `%`
// and `var(--...)` sizes get their dial from the parent or the token.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const DIALS = /var\(--(?:note|heading|title|list|ui|box)-scale\)/;
const SIZED = /(?:font-size:|font:)[^;]*?\b\d*\.?\d+(?:px|rem)/;

// tokens.css has the literals that the dials multiply.
const EXEMPT = new Set(['web/src/lib/styles/tokens.css']);

let files;
try {
	files = execFileSync('git', ['ls-files', 'web/src/**/*.svelte', 'web/src/**/*.css'], {
		encoding: 'utf8'
	})
		.split('\n')
		.filter((f) => f && !EXEMPT.has(f));
} catch {
	console.error('check-type-dials: could not list files');
	process.exit(2);
}

const bad = [];
for (const file of files) {
	const lines = readFileSync(file, 'utf8').split('\n');
	lines.forEach((line, i) => {
		if (!SIZED.test(line) || DIALS.test(line)) return;
		// a size from a token, which includes the dial
		if (/var\(--(?:text-|editor-size)/.test(line)) return;
		bad.push(`${file}:${i + 1}: ${line.trim()}`);
	});
}

if (bad.length) {
	console.error('a literal font size must multiply by a size dial (see tokens.css):');
	for (const b of bad) console.error(`  ${b}`);
	process.exit(1);
}
