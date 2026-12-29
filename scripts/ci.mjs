#!/usr/bin/env node
//   scripts/ci           the areas whose inputs differ from origin/main, or
//                        every area on main
//   scripts/ci --all     every area
//   --force              also an area that passed before on the same inputs
//
// The web tests take minutes and most of a laptop, so .github/workflows/web.yml
// runs them on the pull request.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = 'origin/main';
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const internal = existsSync(join(ROOT, 'scripts/ci.internal.mjs'))
	? await import('./ci.internal.mjs')
	: { AREAS: {}, PROSE: [], CACHES: [], STEPS: [], toolchain: () => [] };

export function compile(glob) {
	let re = '';

	for (const ch of glob.replace(/\*\*\//g, '\0').replace(/\*\*/g, '\x01')) {
		if (ch === '\0') re += '(?:.*/)?';
		else if (ch === '\x01') re += '.*';
		else if (ch === '*') re += '[^/]*';
		else re += ch.replace(/[.+^${}()|[\]\\?]/g, '\\$&');
	}
	const rx = new RegExp(`^${re}$`);
	rx.glob = glob;
	return rx;
}

// The files that each area's checks read. A file that the checks of two areas
// read is in both lists.
export const AREAS = {
	cheap: ['.github/**', 'scripts/ci.test.mjs', 'scripts/dev/**', ...(internal.AREAS.cheap ?? [])],
	rust: [
		'Cargo.toml',
		'Cargo.lock',
		'.cargo/**',
		'clippy.toml',
		'cli/**',
		'core/**',
		'markdown/**',
		'migrations/**',
		'server/**',
		'ashtwin.example.toml',
		'docs/*.json',
		'web/src/lib/app/hue-hex.json',
		'web/src/lib/notes/hands-frame.json',
		'web/src/lib/notes/replay-answer.json',
		'web/src/lib/notes/wikilink-fixtures.json',
		'web/src/lib/markdown/build/**',
		'web/scripts/build-markdown.sh',
	],
	web: [
		'web/**',
		'docs/*.json',
		'docs/mockups/**',
		'core/tests/data/**',
		'markdown/tests/data/**',
		'markdown/wasm/tests/data/**',
		'scripts/check-type-dials.mjs',
	],
};
for (const [area, globs] of Object.entries(internal.AREAS)) AREAS[area] ??= globs;
const AREA_RX = new Map(Object.entries(AREAS).map(([area, globs]) => [area, globs.map(compile)]));

// Prose that no check reads.
const PROSE = ['*.md', 'docs/**/*.md', ...internal.PROSE].map(compile);

// Ignored paths that only contain caches and what the tracked files build.
const CACHES = [
	'**/node_modules/',
	'target/',
	'web/.svelte-kit/',
	'web/build/',
	...internal.CACHES,
].map(compile);

export function areasOf(path) {
	const named = [...AREA_RX].filter(([, rxs]) => rxs.some((rx) => rx.test(path))).map(([area]) => area);
	return named.length || PROSE.some((rx) => rx.test(path)) ? named : Object.keys(AREAS);
}

// Cheapest first. An optional step is skipped if its program isn't installed.
export const STEPS = [
	...internal.STEPS.filter((s) => s.area === 'cheap'),
	{ area: 'cheap', name: 'ci tests', cmd: 'node --test scripts/ci.test.mjs' },
	{ area: 'web', name: 'type dials', cmd: 'node scripts/check-type-dials.mjs' },
	{ area: 'rust', name: 'cargo fmt', cmd: 'cargo fmt --all --check -- --config wrap_comments=true,comment_width=100' },
	{ area: 'web', name: 'web check', cmd: 'npm run check', cwd: 'web' },
	{ area: 'web', name: 'web lint', cmd: 'npm run lint', cwd: 'web' },
	{ area: 'rust', name: 'cargo clippy', cmd: 'cargo clippy --workspace --all-targets -- -D warnings' },
	{ area: 'rust', name: 'cargo test', cmd: 'cargo test --workspace' },
	...internal.STEPS.filter((s) => s.area !== 'cheap'),
];

function git(cwd, ...args) {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function lines(cwd, ...args) {
	return git(cwd, ...args).split('\0').filter(Boolean);
}

export function isClean(cwd) {
	return git(cwd, 'status', '--porcelain', '-z', '--untracked-files=normal') === '';
}

export function contains(cwd, ref) {
	try {
		git(cwd, 'merge-base', '--is-ancestor', ref, 'HEAD');
		return true;
	} catch {
		return false;
	}
}

// On a clean tree HEAD is the files on disk.
export function tracked(cwd, ref = 'HEAD') {
	const files = new Map();
	for (const entry of lines(cwd, 'ls-tree', '-r', '-z', '--full-tree', ref)) {
		const tab = entry.indexOf('\t');
		files.set(entry.slice(tab + 1), entry.slice(0, tab));
	}
	return files;
}

function sha(path) {
	try {
		return createHash('sha1').update(readFileSync(path)).digest('hex');
	} catch {
		return 'unreadable';
	}
}

// A check reads an ignored file under its paths, such as web/.env or a
// scratch spec, as it reads a tracked one.
function ignored(cwd, keep) {
	const files = [];
	const others = (...paths) => lines(cwd, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', ...paths);
	for (const entry of others('--directory')) {
		if (!keep(entry) || CACHES.some((rx) => rx.test(entry))) continue;
		for (const path of entry.endsWith('/') ? others('--', entry) : [entry])
			files.push([path, `ignored ${sha(join(cwd, path))}`]);
	}
	return files;
}

// A check also depends on the tools and the packages it runs with.
export function toolchain(area, cwd) {
	// The same for every worktree, so a missing tool or file names no path.
	const out = (cmd, ...args) => {
		try {
			return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
		} catch {
			return 'none';
		}
	};
	const read = (path) => {
		try {
			return readFileSync(path, 'utf8');
		} catch {
			return 'none';
		}
	};
	if (area === 'rust')
		return [out('rustc', '-vV'), read(join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'config.toml'))];
	if (area === 'web') return [process.version, read(join(cwd, 'web/node_modules/.package-lock.json'))];
	return internal.toolchain(area, out);
}

export function hash(entries, tools) {
	const h = createHash('sha256');
	for (const [path, entry] of entries) h.update(`${entry} ${path}\n`);
	for (const part of tools) h.update(`\0${part}`);
	return h.digest('hex');
}

export function areaHash(area, cwd) {
	const own = AREA_RX.get(area);
	const inputs = [...tracked(cwd)].filter(([path]) => areasOf(path).includes(area));
	const local = ignored(cwd, (path) => own.some((rx) => rx.test(path)));
	return hash([...inputs, ...local], toolchain(area, cwd));
}

// The worktrees of a clone share the record.
export function recordFile(name, cwd) {
	return join(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim(), 'ashtwin', name);
}

export function passedBefore(file, key, sum) {
	try {
		return readFileSync(file, 'utf8').split('\n').includes(`${key} ${sum}`);
	} catch {
		return false;
	}
}

export function recordPass(file, key, sum) {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${key} ${sum}\n`);
}

function selection(cwd, all) {
	const commit = (ref) => {
		try {
			return git(cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`).trim();
		} catch {
			return null;
		}
	};
	let branch = null;
	try {
		branch = git(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD').trim();
	} catch {}
	const base = commit(BASE);
	if (all || !base || branch === 'main' || commit('HEAD') === base) return new Set(Object.keys(AREAS));
	const changed = [
		...lines(cwd, 'diff', '--name-only', '--no-renames', '-z', BASE),
		...lines(cwd, 'ls-files', '--others', '--exclude-standard', '-z'),
	];
	return new Set(changed.flatMap(areasOf));
}

export function plan(cwd, { all = false, force = false } = {}) {
	const selected = selection(cwd, all);
	const clean = isClean(cwd);
	const record = recordFile('ci-passed', cwd);
	return Object.keys(AREAS).map((area) => {
		if (area === 'cheap') return { area, verdict: 'run', always: true };
		if (!selected.has(area)) return { area, verdict: 'none', reason: `no input differs from ${BASE}` };
		const sum = clean ? areaHash(area, cwd) : null;
		if (sum && !force && passedBefore(record, area, sum))
			return { area, verdict: 'skip', reason: `passed before on the same inputs (${sum.slice(0, 12)})` };
		return { area, verdict: 'run', sum };
	});
}

function record(cwd, area) {
	if (!area.sum) return ', not recorded: the tree has uncommitted changes';
	if (!isClean(cwd) || areaHash(area.area, cwd) !== area.sum)
		return ', not recorded: the tree changed during the run';
	recordPass(recordFile('ci-passed', cwd), area.area, area.sum);
	return '';
}

// An area that finished before the first failure keeps its record.
export function run(cwd, planned, { steps = STEPS, log = console.log } = {}) {
	const areas = new Map(
		planned.map((p) => [p.area, { ...p, secs: 0, left: steps.filter((s) => s.area === p.area).length }])
	);
	let stop = null;
	for (const step of steps) {
		const area = areas.get(step.area);
		area.left--;
		if (area.verdict !== 'run' || area.outcome) continue;
		log(`\n=== ${step.name} ===`);
		const started = Date.now();
		const [cmd, ...args] = step.cmd.split(' ');
		const done = spawnSync(cmd, args, { cwd: join(cwd, step.cwd ?? ''), stdio: 'inherit' });
		const secs = Math.round((Date.now() - started) / 1000);
		area.secs += secs;
		if (step.optional && done.error?.code === 'ENOENT') {
			area.outcome = `did NOT run: ${cmd} is not installed`;
		} else if (done.status !== 0) {
			if (done.error) log(done.error.message);
			area.outcome = `FAILED at ${step.name}`;
			stop = step.name;
			break;
		} else {
			log(`=== ${step.name}: ${secs}s ===`);
			if (!area.left) area.outcome = `ran and passed in ${area.secs} s${area.always ? '' : record(cwd, area)}`;
		}
	}
	log('');
	for (const area of areas.values()) {
		const unfinished = {
			run: `did not finish: the run stopped at ${stop}`,
			skip: `skipped: ${area.reason}`,
			none: `not selected: ${area.reason}`,
		};
		log(`ci: ${area.area.padEnd(8)}${area.outcome ?? unfinished[area.verdict]}`);
	}
	if (!contains(cwd, BASE))
		log(`ci: HEAD does not contain ${BASE}, so this run did not check the tree that merges`);
	return stop ? 1 : 0;
}

function main(argv) {
	const unknown = argv.find((a) => a !== '--all' && a !== '--force');
	if (unknown) {
		console.error(`ci: unknown argument ${unknown}; ci takes --all and --force`);
		return 2;
	}
	const status = run(ROOT, plan(ROOT, { all: argv.includes('--all'), force: argv.includes('--force') }));
	console.log('ci: the web tests did not run; GitHub runs them on the pull request');
	return status;
}

const entry = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (entry) process.exit(main(process.argv.slice(2)));
