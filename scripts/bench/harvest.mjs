// Durations are in nanoseconds. A parameterized bench's id ends in a numeric
// segment ("core/corpus_scale/fts_search_common/1000").

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { hostname, cpus } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

function arg(name) {
	const i = process.argv.indexOf(name);
	return i === -1 ? null : process.argv[i + 1];
}

const criterionDir = arg('--criterion');
const webJson = arg('--web');
const historyPath = arg('--history');
if (!historyPath || (!criterionDir && !webJson)) {
	console.error('usage: harvest.mjs [--criterion <dir>] [--web <json>] --history <jsonl>');
	process.exit(2);
}

function git(...args) {
	try {
		return execFileSync('git', args, { encoding: 'utf8', cwd: REPO_ROOT }).trim();
	} catch {
		return '';
	}
}

const results = [];

function walkCriterion(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const sub = join(dir, entry.name);
		const benchMeta = join(sub, 'new', 'benchmark.json');
		if (existsSync(benchMeta)) {
			const meta = JSON.parse(readFileSync(benchMeta, 'utf8'));
			const est = JSON.parse(readFileSync(join(sub, 'new', 'estimates.json'), 'utf8'));
			results.push({
				id: `core/${meta.full_id}`,
				mean_ns: est.mean.point_estimate,
				median_ns: est.median.point_estimate,
				stddev_ns: est.std_dev.point_estimate,
				samples: null
			});
		} else {
			walkCriterion(sub);
		}
	}
}

if (criterionDir) {
	if (!existsSync(criterionDir)) {
		console.error(`no criterion output at ${criterionDir}`);
		process.exit(1);
	}
	walkCriterion(criterionDir);
}

if (webJson) {
	const out = JSON.parse(readFileSync(webJson, 'utf8'));
	for (const file of out.files ?? []) {
		for (const group of file.groups ?? []) {
			// vitest's fullName is "<file> > <describe name>".
			const groupName = group.fullName.split(' > ').at(-1).trim();
			for (const b of group.benchmarks ?? []) {
				results.push({
					id: `web/${groupName}/${b.name}`,
					// vitest reports milliseconds.
					mean_ns: b.mean * 1e6,
					median_ns: b.median * 1e6,
					stddev_ns: b.sd * 1e6,
					samples: b.sampleCount
				});
			}
		}
	}
}

if (results.length === 0) {
	console.error('harvest found no benchmark results');
	process.exit(1);
}
results.sort((a, b) => a.id.localeCompare(b.id));

const record = {
	schema: 1,
	ts: new Date().toISOString(),
	rev: git('rev-parse', '--short', 'HEAD'),
	branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
	dirty: git('status', '--porcelain') !== '',
	host: hostname(),
	cpu: cpus()[0]?.model ?? 'unknown',
	results
};

appendFileSync(historyPath, JSON.stringify(record) + '\n');
console.log(`recorded ${results.length} benchmarks @ ${record.rev || 'no-git'} → ${historyPath}`);

// Must match the report's default comparison: each benchmark's median over
// the runs at this commit against its median at the previous commit.
const revKeyOf = (run) => (run.rev || '?') + (run.dirty ? '*' : '');
const currentRev = revKeyOf(record);
const all = readFileSync(historyPath, 'utf8')
	.trim()
	.split('\n')
	.map((line) => JSON.parse(line));
const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const history = new Map();
all.forEach((run, idx) => {
	const key = revKeyOf(run);
	for (const r of run.results) {
		if (!history.has(r.id)) history.set(r.id, new Map());
		const perRev = history.get(r.id);
		if (!perRev.has(key)) perRev.set(key, { means: [], lastIdx: idx });
		const g = perRev.get(key);
		g.means.push(r.mean_ns);
		g.lastIdx = idx;
	}
});
const moved = [];
let comparable = false;
for (const r of results) {
	const perRev = history.get(r.id);
	if (!perRev) continue;
	const prior = [...perRev.entries()]
		.filter(([rev]) => rev !== currentRev)
		.sort((a, b) => a[1].lastIdx - b[1].lastIdx)
		.at(-1);
	if (!prior) continue;
	comparable = true;
	const base = median(prior[1].means);
	if (base <= 0) continue;
	const delta = (median(perRev.get(currentRev).means) - base) / base;
	if (Math.abs(delta) >= 0.1) moved.push({ id: r.id, delta });
}
moved.sort((a, b) => b.delta - a.delta);
for (const m of moved) {
	const pct = (m.delta * 100).toFixed(1);
	console.log(`  ${m.delta > 0 ? 'slower' : 'faster'} ${pct.padStart(7)}%  ${m.id}`);
}
if (comparable && moved.length === 0)
	console.log('  no benchmark moved ≥10% vs the previous commit');
