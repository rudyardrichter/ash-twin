import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '../..');
const ENDINGS = ['', '.ts', '.js', '.svelte', '.svelte.ts', '/index.ts'];

const FROM = /^\s*(?:import|export)\s+(?!type\b)[^;'"]*?\bfrom\s+['"]([^'"]+)['"]/gm;
const BARE = /^\s*import\s+['"]([^'"]+)['"]/gm;

function resolve(from: string, name: string): string | null {
	const base = name.startsWith('$lib/')
		? path.join(SRC, 'lib', name.slice('$lib/'.length))
		: name.startsWith('.')
			? path.resolve(path.dirname(from), name)
			: null;
	if (!base) return null;
	const found = ENDINGS.map((e) => base + e).find((f) => existsSync(f) && statSync(f).isFile());
	return found ?? null;
}

function imports(file: string): string[] {
	if (!/\.(ts|js|svelte)$/.test(file)) return [];
	const source = readFileSync(file, 'utf8');
	const names = [...source.matchAll(FROM), ...source.matchAll(BARE)].map((m) => m[1]!);
	return names.map((n) => resolve(file, n)).filter((f) => f !== null);
}

function loaded(entries: string[]): Set<string> {
	const seen = new Set<string>();
	const todo = entries.map((e) => path.join(SRC, e));
	for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
		if (seen.has(file)) continue;
		seen.add(file);
		todo.push(...imports(file));
	}
	return seen;
}

const keysOf = (files: Set<string>) =>
	[...files]
		.map((f) => path.relative(SRC, f))
		.filter((f) => f.startsWith(path.join('lib', 'keys') + path.sep))
		.sort();

describe('what a page loads at its start', () => {
	it('the desktop page and the phone page load one file of lib/keys', () => {
		const files = loaded([
			'routes/+layout.svelte',
			'routes/+layout.ts',
			'routes/+page.svelte',
			'routes/m/+layout.svelte',
			'routes/m/+page.svelte'
		]);
		// A walk that misses imports could pass the check below by mistake.
		expect(files.size).toBeGreaterThan(50);
		expect(keysOf(files)).toEqual([path.join('lib', 'keys', 'state.svelte.ts')]);
	});

	it('no page loads the code of an ask', () => {
		const files = loaded([
			'routes/+layout.svelte',
			'routes/+page.svelte',
			'routes/m/+layout.svelte',
			'routes/m/+page.svelte',
			'routes/invite/+page.svelte',
			'routes/login/+page.svelte',
			'routes/welcome/+page.svelte'
		]);
		const names = [...files].map((f) => path.relative(SRC, f));
		for (const late of [
			'lib/keys/ask.ts',
			'lib/keys/cpace.ts',
			'lib/keys/answer.svelte.ts',
			'lib/components/settings/AskPopup.svelte'
		]) {
			expect(existsSync(path.join(SRC, late))).toBe(true);
			expect(names).not.toContain(path.normalize(late));
		}
	});

	it('the walk sees a static import of the key code', () => {
		expect(keysOf(loaded(['lib/keys/KeyStrip.svelte']))).toContain(
			path.join('lib', 'keys', 'state.svelte.ts')
		);
		expect(keysOf(loaded(['lib/auth/auth.ts']))).toContain(path.join('lib', 'keys', 'prf.ts'));
	});
});
