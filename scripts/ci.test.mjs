import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AREAS, areasOf, plan, recordFile, run } from './ci.mjs';

const EVERY = Object.keys(AREAS);
// A tree with scripts/ci.internal.mjs has more areas.
const SHOWN = ['cheap', 'rust', 'web'];

test('a web-only diff does not select Rust', () => {
	assert.deepEqual(areasOf('web/src/lib/app/folds.ts'), ['web']);
	assert.deepEqual(areasOf('web/README.md'), ['web']);
});

test('a path in no area selects every area', () => {
	assert.deepEqual(areasOf('iac/main.tf'), EVERY);
	assert.deepEqual(areasOf('scripts/ci.mjs'), EVERY);
});

test('a file that the checks of two areas read selects both', () => {
	assert.deepEqual(areasOf('docs/log.contract.json'), ['rust', 'web']);
	assert.deepEqual(areasOf('web/src/lib/notes/wikilink-fixtures.json'), ['rust', 'web']);
});

// A read that the patterns miss, such as a path built from a constant, must be
// added to AREAS by hand.
test('each file that a test reads outside its own directory is an input of its area', () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..');
	const READS = [
		{ area: 'web', dir: 'web/', rx: /['"`]((?:\.\.\/){2,}[^'"`$]+)/g },
		{ area: 'rust', dir: null, rx: /include_(?:str|bytes)!\(\s*"([^"]+)"/g },
	];
	const missing = [];
	const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0');
	for (const file of tracked) {
		const read = /^web\/src\/.*\.ts$/.test(file) ? READS[0] : file.endsWith('.rs') ? READS[1] : null;
		if (!read) continue;
		const text = readFileSync(join(root, file), 'utf8');
		const targets = [...text.matchAll(read.rx)].map(([, rel]) => normalize(join(dirname(file), rel)));
		const own = read.dir ?? `${file.split('/')[0]}/`;
		for (const target of targets)
			if (!target.startsWith(own) && !areasOf(target).includes(read.area)) missing.push(`${file} reads ${target}`);
	}
	assert.deepEqual(missing, []);
});

test("prose doesn't select an area, and the dev stack only selects the cheap checks", () => {
	assert.deepEqual(areasOf('README.md'), []);
	assert.deepEqual(areasOf('scripts/dev/stack.sh'), ['cheap']);
	assert.deepEqual(areasOf('scripts/check-type-dials.mjs'), ['web']);
});

const GIT = [
	'-c',
	'user.name=ci',
	'-c',
	'user.email=ci@example.com',
	'-c',
	'commit.gpgsign=false',
	'-c',
	'core.hooksPath=/dev/null',
];

function git(cwd, ...args) {
	return execFileSync('git', [...GIT, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(dir, files) {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
}

function commit(dir, files) {
	write(dir, files);
	git(dir, 'add', '-A');
	git(dir, 'commit', '-q', '-m', 'change');
}

function repo(t) {
	const dir = mkdtempSync(join(tmpdir(), 'ci-test-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	git(dir, 'init', '-q', '-b', 'main');
	commit(dir, {
		'.gitignore': 'zz*\nnode_modules/\n',
		'core/src/lib.rs': 'fn a() {}\n',
		'web/src/a.ts': 'export const a = 1;\n',
	});
	git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	git(dir, 'checkout', '-q', '-b', 'topic');
	return dir;
}

const verdicts = (planned) =>
	Object.fromEntries(planned.filter((p) => SHOWN.includes(p.area)).map((p) => [p.area, p.verdict]));

const NOOP = EVERY.map((area) => ({ area, name: area, cmd: 'true' }));

function ran(dir, steps = NOOP) {
	const out = [];
	const status = run(dir, plan(dir), { steps, log: (line) => out.push(line) });
	return { status, out: out.join('\n') };
}

test('a record only skips an area for the same inputs', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	assert.deepEqual(verdicts(plan(dir)), { cheap: 'run', rust: 'none', web: 'run' });
	assert.equal(ran(dir).status, 0);
	const again = ran(dir);
	assert.match(again.out, /ci: web +skipped: passed before on the same inputs/);
	assert.match(again.out, /ci: rust +not selected: no input differs from origin\/main/);

	commit(dir, { 'core/src/lib.rs': 'fn b() {}\n' });
	assert.deepEqual(verdicts(plan(dir)), { cheap: 'run', rust: 'run', web: 'skip' });

	commit(dir, { 'web/src/a.ts': 'export const a = 3;\n' });
	assert.equal(verdicts(plan(dir)).web, 'run');
});

test('the worktrees of a clone share the record', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	const other = `${dir}-other`;
	t.after(() => rmSync(other, { recursive: true, force: true }));
	git(dir, 'worktree', 'add', '-q', '-b', 'other', other);
	assert.equal(recordFile('ci-passed', other), recordFile('ci-passed', dir));
	ran(other);
	assert.equal(verdicts(plan(dir)).web, 'skip');
});

test('a dirty tree runs and does not record', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	write(dir, { 'web/src/b.ts': 'export const b = 1;\n' });
	assert.match(ran(dir).out, /ci: web +ran and passed in \d+ s, not recorded: the tree has uncommitted changes/);
	rmSync(join(dir, 'web/src/b.ts'));
	assert.equal(verdicts(plan(dir)).web, 'run');
});

test('a check that changes the tree does not record', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	const steps = [...NOOP, { area: 'web', name: 'writes', cmd: 'touch web/src/new.ts' }];
	assert.match(ran(dir, steps).out, /ci: web +ran and passed in \d+ s, not recorded: the tree changed during the run/);
	rmSync(join(dir, 'web/src/new.ts'));
	assert.equal(verdicts(plan(dir)).web, 'run');
});

test('a failure stops the run, and an area that finished before it keeps its record', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n', 'core/src/lib.rs': 'fn b() {}\n' });
	const steps = [
		{ area: 'web', name: 'web check', cmd: 'true' },
		{ area: 'rust', name: 'cargo test', cmd: 'false' },
		{ area: 'cheap', name: 'smoke scope', cmd: 'true' },
	];
	const { status, out } = ran(dir, steps);
	assert.equal(status, 1);
	assert.match(out, /ci: rust +FAILED at cargo test/);
	assert.match(out, /ci: cheap +did not finish: the run stopped at cargo test/);
	assert.deepEqual(verdicts(plan(dir)), { cheap: 'run', rust: 'run', web: 'skip' });
});

test('an optional step whose program is absent neither fails the run nor records', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	const steps = [...NOOP.filter((s) => s.area !== 'web'), { area: 'web', name: 'a', cmd: 'no-such-tool', optional: true }];
	const { status, out } = ran(dir, steps);
	assert.equal(status, 0);
	assert.match(out, /ci: web +did NOT run: no-such-tool is not installed/);
	assert.equal(verdicts(plan(dir)).web, 'run');
});

test('--all selects every area, and --force runs an area that passed before', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	assert.deepEqual(verdicts(plan(dir, { all: true })), { cheap: 'run', rust: 'run', web: 'run' });
	ran(dir);
	assert.equal(verdicts(plan(dir, { all: true })).web, 'skip');
	assert.equal(verdicts(plan(dir, { all: true, force: true })).web, 'run');
});

test('on main, at the commit of origin/main, and with no origin/main, every area is selected', (t) => {
	const dir = repo(t);
	git(dir, 'checkout', '-q', 'main');
	assert.ok(plan(dir).every((p) => p.verdict === 'run'));
	git(dir, 'checkout', '-q', '--detach', 'origin/main');
	assert.ok(plan(dir).every((p) => p.verdict === 'run'));
	git(dir, 'checkout', '-q', 'topic');
	commit(dir, { 'core/src/lib.rs': 'fn b() {}\n' });
	assert.equal(verdicts(plan(dir)).web, 'none');
	git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
	assert.ok(plan(dir).every((p) => p.verdict === 'run'));
});

test('an ignored file under the paths of an area is an input of it, and a cache is not', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	ran(dir);
	write(dir, { 'web/node_modules/x/index.js': '1\n', 'zz-notes.txt': 'scratch\n' });
	assert.equal(verdicts(plan(dir)).web, 'skip');
	write(dir, { 'web/src/zz.spec.ts': 'scratch\n' });
	assert.equal(verdicts(plan(dir)).web, 'run');
	rmSync(join(dir, 'web/src/zz.spec.ts'));
	assert.equal(verdicts(plan(dir)).web, 'skip');
});

test('a run on a branch that does not contain origin/main says so', (t) => {
	const dir = repo(t);
	commit(dir, { 'web/src/a.ts': 'export const a = 2;\n' });
	git(dir, 'checkout', '-q', 'main');
	commit(dir, { 'core/src/lib.rs': 'fn b() {}\n' });
	git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
	git(dir, 'checkout', '-q', 'topic');
	assert.match(ran(dir).out, /HEAD does not contain origin\/main, so this run did not check the tree that merges/);
	git(dir, 'merge', '-q', '--no-edit', 'main');
	assert.doesNotMatch(ran(dir).out, /does not contain/);
});
