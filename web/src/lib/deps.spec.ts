import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import pkg from '../../package.json';

const SRC = resolve(import.meta.dirname, '..');
const SPECIFIER = /(?:\bfrom|\bimport\s*\(?)\s*'([\w@$./-]+)'/g;

const packageOf = (spec: string) => spec.match(/^(@[^/]+\/[^/]+|[^/]+)/)![1]!;
const bare = (spec: string) => !/^(\.|\$|node:)/.test(spec);

// A package only installed as another package's dependency resolves until
// that package drops it or pins a version this code can't use.
describe('package.json', () => {
	it('declares every package the source imports', () => {
		const declared = new Set(
			Object.keys({ ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>)
		);
		const missing = new Set<string>();
		for (const file of readdirSync(SRC, { recursive: true, withFileTypes: true })) {
			// A failed browser test makes a directory with the name of its spec file.
			if (!file.isFile() || !/\.(ts|js|svelte)$/.test(file.name)) continue;
			const source = readFileSync(resolve(file.parentPath, file.name), 'utf8');
			for (const [, spec] of source.matchAll(SPECIFIER)) {
				if (bare(spec!) && !declared.has(packageOf(spec!))) missing.add(packageOf(spec!));
			}
		}
		expect([...missing].sort()).toEqual([]);
	});
});
