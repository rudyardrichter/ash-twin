// Prints where md.ts and the CommonMark parser differ on a directory of
// exported notes, grouped by cause.
//
//   cd web
//   node --experimental-strip-types --import ./scripts/lib-alias.mjs \
//     scripts/markdown-diff.mjs DIR [--json]

import { diffDir, render } from '../src/lib/notes/markdown-diff';

const [dir, flag] = process.argv.slice(2);
if (!dir || (flag !== undefined && flag !== '--json')) {
	console.error('usage: markdown-diff.mjs DIR [--json]');
	process.exit(2);
}
const report = await diffDir(dir);
process.stdout.write(flag ? `${JSON.stringify(report, null, 2)}\n` : render(report));
