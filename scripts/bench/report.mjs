// The page must open from file://, so it can't load external assets.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

function arg(name) {
	const i = process.argv.indexOf(name);
	return i === -1 ? null : process.argv[i + 1];
}

const historyPath = arg('--history');
const outPath = arg('--out');
if (!historyPath || !outPath) {
	console.error('usage: report.mjs --history <jsonl> --out <html>');
	process.exit(2);
}

if (!existsSync(historyPath)) {
	console.error(`no bench history at ${historyPath} — run scripts/bench/run.sh first`);
	process.exit(1);
}
const runs = readFileSync(historyPath, 'utf8')
	.trim()
	.split('\n')
	.filter(Boolean)
	.map((line) => JSON.parse(line));
if (runs.length === 0) {
	console.error(`no runs in ${historyPath}`);
	process.exit(1);
}

// </script> inside the JSON would end the inline script block early.
const data = JSON.stringify(runs).replace(/</g, '\\u003c');

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ashtwin bench</title>
<style>
:root {
  color-scheme: light;
  --page: #f9f9f7; --surface: #fcfcfb;
  --ink: #0b0b0b; --ink-2: #52514e; --muted: #898781;
  --grid: #e1e0d9; --baseline: #c3c2b7; --border: rgba(11,11,11,0.10);
  --series-1: #2a78d6; --series-2: #008300; --series-3: #e87ba4; --series-4: #eda100;
  --good: #006300; --warning: #b47c00; --serious: #b4512f; --critical: #d03b3b;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --page: #0d0d0d; --surface: #1a1a19;
    --ink: #ffffff; --ink-2: #c3c2b7; --muted: #898781;
    --grid: #2c2c2a; --baseline: #383835; --border: rgba(255,255,255,0.10);
    --series-1: #3987e5; --series-2: #008300; --series-3: #d55181; --series-4: #c98500;
    --good: #0ca30c; --warning: #fab219; --serious: #ec835a; --critical: #d03b3b;
  }
}
* { box-sizing: border-box; margin: 0; }
body {
  background: var(--page); color: var(--ink);
  font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
  padding: 32px 24px 64px;
}
main { max-width: 1160px; margin: 0 auto; }
h1 { font-size: 22px; font-weight: 600; }
h2 { font-size: 15px; font-weight: 600; margin: 36px 0 12px; }
.sub { color: var(--ink-2); margin-top: 4px; }
.sub code { font-family: ui-monospace, monospace; font-size: 12px; }
.kpis { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 20px; }
.tile {
  background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  padding: 12px 16px; min-width: 150px;
}
.tile .label { color: var(--ink-2); font-size: 12px; }
.tile .value { font-size: 26px; font-weight: 600; margin-top: 2px; }
.tile .note { color: var(--muted); font-size: 12px; margin-top: 2px; }
.controls {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  margin: 2px 0 8px; color: var(--ink-2); font-size: 13px;
}
.controls select {
  background: var(--surface); color: var(--ink);
  border: 1px solid var(--border); border-radius: 6px;
  padding: 4px 8px; font: inherit; font-size: 13px; max-width: 100%;
  font-variant-numeric: tabular-nums;
}
.controls select:focus-visible { outline: 2px solid var(--series-1); outline-offset: 1px; }
.flags { display: flex; flex-direction: column; gap: 6px; }
.flag {
  display: flex; gap: 10px; align-items: baseline;
  background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  padding: 8px 14px;
}
.flag .delta { font-weight: 600; min-width: 88px; }
.flag .id { font-family: ui-monospace, monospace; font-size: 12.5px; }
.flag .abs { color: var(--ink-2); font-size: 12.5px; margin-left: auto; white-space: nowrap; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: 16px; }
.card {
  background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
  padding: 14px 16px 10px; min-width: 0;
}
.card h3 { font-size: 13px; font-weight: 600; font-family: ui-monospace, monospace; }
.card .meta { color: var(--muted); font-size: 11.5px; margin: 2px 0 8px; }
.legend { display: flex; flex-wrap: wrap; gap: 12px; margin: 6px 0 2px; }
.legend .key { display: inline-flex; align-items: center; gap: 6px; color: var(--ink-2); font-size: 12px; }
.legend .swatch { width: 14px; height: 2px; border-radius: 1px; }
svg { display: block; width: 100%; height: auto; }
svg text { font: 10.5px system-ui, sans-serif; fill: var(--muted); font-variant-numeric: tabular-nums; }
.gridline { stroke: var(--grid); stroke-width: 1; }
.baseline { stroke: var(--baseline); stroke-width: 1; }
.series { fill: none; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
.dot { stroke: var(--surface); stroke-width: 2; }
.crosshair { stroke: var(--baseline); stroke-width: 1; visibility: hidden; }
details { margin-top: 6px; }
summary { color: var(--muted); font-size: 12px; cursor: pointer; }
table { border-collapse: collapse; margin-top: 8px; width: 100%; overflow-x: auto; display: block; }
th, td {
  text-align: right; padding: 3px 10px 3px 0; font-size: 12px;
  font-variant-numeric: tabular-nums; border-bottom: 1px solid var(--grid);
}
th:first-child, td:first-child { text-align: left; font-family: ui-monospace, monospace; }
th { color: var(--ink-2); font-weight: 500; }
#tooltip {
  position: fixed; pointer-events: none; z-index: 10; visibility: hidden;
  background: var(--surface); border: 1px solid var(--border); border-radius: 6px;
  padding: 8px 10px; font-size: 12px; box-shadow: 0 2px 10px rgba(0,0,0,0.12);
  max-width: 320px;
}
#tooltip .when { color: var(--ink-2); margin-bottom: 4px; }
#tooltip .row { display: flex; align-items: center; gap: 6px; }
#tooltip .row .swatch { width: 12px; height: 2px; border-radius: 1px; flex: none; }
#tooltip .row .v { font-weight: 600; font-variant-numeric: tabular-nums; }
#tooltip .row .n { color: var(--ink-2); }
.empty { color: var(--ink-2); background: var(--surface); border: 1px solid var(--border);
  border-radius: 8px; padding: 14px 16px; }
footer { color: var(--muted); font-size: 12px; margin-top: 40px; }
footer code { font-family: ui-monospace, monospace; }
</style>
<body>
<main>
  <h1>ashtwin bench</h1>
  <p class="sub" id="header-sub"></p>
  <div class="kpis" id="kpis"></div>
  <h2>Flags — commit against commit</h2>
  <div class="controls" id="controls"></div>
  <p class="sub" id="flags-sub"></p>
  <div class="flags" id="flags"></div>
  <h2>Scaling — latest run</h2>
  <p class="sub">Mean time (linear) against the synthetic size knob (corpus notes, log-tail updates, body KB; log-spaced). The exponent is the observed growth rate between the smallest and largest size.</p>
  <div class="grid" id="scaling"></div>
  <h2>Trends — indexed, first recorded run = 100</h2>
  <p class="sub">Each line is one benchmark (one parameter value), divided by its own first recording — flat is stable, up is a regression. Hover for absolute times.</p>
  <div class="grid" id="trends"></div>
  <footer id="foot"></footer>
</main>
<div id="tooltip"></div>
<script>
const RUNS = ${data};

const SERIES_VARS = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)'];
const SVG = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, text) {
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	if (text !== undefined) node.textContent = text;
	return node;
}
function svgEl(tag, attrs = {}, text) {
	const node = document.createElementNS(SVG, tag);
	for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
	if (text !== undefined) node.textContent = text;
	return node;
}
function fmtNs(ns) {
	if (!isFinite(ns)) return '—';
	if (ns < 1e3) return ns.toFixed(0) + ' ns';
	if (ns < 1e6) return (ns / 1e3).toPrecision(3) + ' µs';
	if (ns < 1e9) return (ns / 1e6).toPrecision(3) + ' ms';
	return (ns / 1e9).toPrecision(3) + ' s';
}
function runLabel(run) {
	return (run.rev || '?') + (run.dirty ? '*' : '') + ' · ' + run.ts.slice(0, 10);
}

// A benchmark id ends in a numeric segment when it is parameterized:
// family is the id minus that segment.
function familyOf(id) {
	const parts = id.split('/');
	const last = parts.at(-1);
	if (/^\\d+$/.test(last)) return { family: parts.slice(0, -1).join('/'), param: Number(last) };
	return { family: id, param: null };
}

const latest = RUNS.at(-1);
// Dirty runs are code that may match no commit; the * suffix keeps them
// from polluting the clean rev's fold.
const revKey = (run) => (run.rev || '?') + (run.dirty ? '*' : '');
const latestRev = revKey(latest);
const byIdHistory = new Map(); // id -> [{run index, mean_ns, rev key}]
RUNS.forEach((run, ri) => {
	for (const r of run.results) {
		if (!byIdHistory.has(r.id)) byIdHistory.set(r.id, []);
		byIdHistory.get(r.id).push({ ri, mean: r.mean_ns, rev: revKey(run) });
	}
});

function median(xs) {
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// The comparison is commit vs commit, never run vs run: repeat runs at a
// rev fold to their median, so re-running sharpens a commit's numbers
// without changing which commits are compared.
const commits = (() => {
	const byKey = new Map(); // rev key -> {key, ts, runs, lastRi}, chronological below
	RUNS.forEach((run, ri) => {
		if (!byKey.has(revKey(run))) byKey.set(revKey(run), { key: revKey(run), runs: 0, ts: run.ts, lastRi: ri });
		const c = byKey.get(revKey(run));
		c.runs += 1;
		c.ts = run.ts;
		c.lastRi = ri;
	});
	return [...byKey.values()].sort((a, b) => a.lastRi - b.lastRi);
})();

// id -> Map(rev key -> median of that commit's runs)
const foldOf = new Map();
for (const [id, hist] of byIdHistory) {
	const perCommit = new Map();
	for (const h of hist) {
		if (!perCommit.has(h.rev)) perCommit.set(h.rev, []);
		perCommit.get(h.rev).push(h.mean);
	}
	foldOf.set(id, new Map([...perCommit.entries()].map(([rev, means]) => [rev, median(means)])));
}

const MEDIAN5 = '__median5';

// The "from" side of a comparison for one benchmark: a commit's fold, or
// the median over the ≤5 commits before the "to" commit.
function fromValue(id, fromKey, toIdx) {
	const perCommit = foldOf.get(id);
	if (!perCommit) return null;
	if (fromKey !== MEDIAN5) return perCommit.get(fromKey) ?? null;
	const window = commits
		.slice(Math.max(0, toIdx - 5), toIdx)
		.map((c) => perCommit.get(c.key))
		.filter((v) => v !== undefined);
	return window.length ? median(window) : null;
}

document.getElementById('header-sub').append(
	Object.assign(document.createElement('span'), {
		textContent:
			runLabel(latest) + ' on ' + latest.host + ' · ' + RUNS.length + ' run' + (RUNS.length === 1 ? '' : 's') + ' recorded'
	})
);

const kpis = document.getElementById('kpis');
function tile(label, value, note) {
	const t = el('div', { class: 'tile' });
	t.append(el('div', { class: 'label' }, label), el('div', { class: 'value' }, value));
	if (note) t.append(el('div', { class: 'note' }, note));
	kpis.append(t);
}

// ordinal 0 = the newest commit.
function commitLabel(idx) {
	const c = commits[idx];
	const ago = commits.length - 1 - idx;
	const rel = ago === 0 ? 'this commit' : ago + ' commit' + (ago === 1 ? '' : 's') + ' ago';
	return c.key + ' · ' + c.ts.slice(0, 10) + ' · ' + c.runs + ' run' + (c.runs === 1 ? '' : 's') + ' · ' + rel;
}

const controls = document.getElementById('controls');
function picker(id) {
	const select = el('select', { id });
	commits.forEach((c, idx) => select.append(el('option', { value: String(idx) }, commitLabel(idx))));
	return select;
}
// Subject first: the flags describe changes IN the compared commit,
// RELATIVE to the baseline, so the row reads "compare this commit
// against 1 commit ago".
const toSelect = picker('to-commit');
const fromSelect = picker('from-commit');
fromSelect.append(el('option', { value: MEDIAN5 }, 'median of the ≤5 commits before it'));
// Default: this commit against the previous one, degrading to whatever exists.
toSelect.value = String(commits.length - 1);
fromSelect.value = String(Math.max(0, commits.length - 2));
controls.append(
	el('label', { for: 'to-commit' }, 'Compare'),
	toSelect,
	el('label', { for: 'from-commit' }, 'against'),
	fromSelect
);

const flagsSub = document.getElementById('flags-sub');
const flags = document.getElementById('flags');

function renderFlags() {
	const toIdx = Number(toSelect.value);
	const from = fromSelect.value;
	const toKey = commits[toIdx].key;
	const fromText =
		from === MEDIAN5
			? 'the median of the ' + Math.min(5, toIdx) + ' commit' + (Math.min(5, toIdx) === 1 ? '' : 's') + ' before it'
			: commits[Number(from)].key;

	const deltas = [];
	let compared = 0;
	for (const id of foldOf.keys()) {
		const now = foldOf.get(id).get(toKey);
		const base = fromValue(id, from === MEDIAN5 ? MEDIAN5 : commits[Number(from)].key, toIdx);
		if (now === undefined || base === null || base <= 0) continue;
		compared += 1;
		deltas.push({ id, base, now, delta: now / base - 1 });
	}
	const regressions = deltas.filter((d) => d.delta >= 0.1).sort((a, b) => b.delta - a.delta);
	const improvements = deltas.filter((d) => d.delta <= -0.1).sort((a, b) => a.delta - b.delta);

	kpis.replaceChildren();
	tile('Benchmarks', String(compared), 'present on both sides of the comparison');
	tile('Regressions', String(regressions.length), '≥10% slower in ' + commits[toIdx].key);
	tile('Improvements', String(improvements.length), '≥10% faster in ' + commits[toIdx].key);

	flagsSub.textContent =
		'Per benchmark: ' + commits[toIdx].key + '\\'s median-over-runs against ' + fromText +
		'. Repeat runs at a commit fold to their median, so re-runs sharpen a commit without changing ' +
		'which commits are compared.';

	flags.replaceChildren();
	const flagged = [...regressions, ...improvements];
	if (flagged.length === 0) {
		flags.append(el('div', { class: 'empty' },
			'No benchmark moved ≥10% between ' + fromText + ' and ' + commits[toIdx].key + '.'));
		return;
	}
	for (const f of flagged) {
		const row = el('div', { class: 'flag' });
		const up = f.delta > 0;
		const sev = !up ? 'good' : f.delta >= 0.25 ? 'serious' : 'warning';
		const d = el('span', { class: 'delta' }, (up ? '▲ +' : '▼ ') + (f.delta * 100).toFixed(1) + '%');
		d.style.color = 'var(--' + sev + ')';
		row.append(
			d,
			el('span', { class: 'id' }, f.id),
			el('span', { class: 'abs' }, fmtNs(f.base) + ' → ' + fmtNs(f.now))
		);
		flags.append(row);
	}
}
fromSelect.addEventListener('change', renderFlags);
toSelect.addEventListener('change', renderFlags);
renderFlags();

// Everything arrives in data space plus explicit scale functions and
// ticks, so trends (linear index) and scaling (log-spaced x) share the
// renderer, the crosshair, and the table view.
const W = 640, H = 230, PAD = { l: 52, r: 14, t: 10, b: 26 };
const tooltip = document.getElementById('tooltip');

function renderChart(card, spec) {
	// spec: { series: [{name, color, pts: [{x, y, tip}] }], xTicks: [{x,label}],
	//         yTicks: [{y,label}], xOf, yOf, tipHeader(xIndex) }
	const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img' });
	const x0 = PAD.l, x1 = W - PAD.r, y0 = H - PAD.b, y1 = PAD.t;

	for (const t of spec.yTicks) {
		const y = spec.yOf(t.y);
		svg.append(svgEl('line', { class: 'gridline', x1: x0, x2: x1, y1: y, y2: y }));
		svg.append(svgEl('text', { x: x0 - 6, y: y + 3.5, 'text-anchor': 'end' }, t.label));
	}
	svg.append(svgEl('line', { class: 'baseline', x1: x0, x2: x1, y1: y0, y2: y0 }));
	for (const t of spec.xTicks) {
		const x = spec.xOf(t.x);
		svg.append(svgEl('text', { x, y: y0 + 16, 'text-anchor': t.anchor ?? 'middle' }, t.label));
	}

	for (const s of spec.series) {
		const pts = s.pts.map((p) => [spec.xOf(p.x), spec.yOf(p.y)]);
		if (pts.length > 1) {
			const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
			const path = svgEl('path', { class: 'series', d });
			path.style.stroke = s.color;
			svg.append(path);
		}
		for (const [px, py] of pts) {
			const dot = svgEl('circle', { class: 'dot', cx: px, cy: py, r: 4 });
			dot.style.fill = s.color;
			svg.append(dot);
		}
	}

	const cross = svgEl('line', { class: 'crosshair', y1, y2: y0 });
	svg.append(cross);

	const xs = [...new Set(spec.series.flatMap((s) => s.pts.map((p) => p.x)))].sort((a, b) => a - b);
	svg.addEventListener('pointermove', (ev) => {
		const rect = svg.getBoundingClientRect();
		const mx = ((ev.clientX - rect.left) / rect.width) * W;
		let best = xs[0], bd = Infinity;
		for (const x of xs) {
			const d = Math.abs(spec.xOf(x) - mx);
			if (d < bd) { bd = d; best = x; }
		}
		cross.setAttribute('x1', spec.xOf(best));
		cross.setAttribute('x2', spec.xOf(best));
		cross.style.visibility = 'visible';
		tooltip.replaceChildren(el('div', { class: 'when' }, spec.tipHeader(best)));
		for (const s of spec.series) {
			const p = s.pts.find((p) => p.x === best);
			if (!p) continue;
			const row = el('div', { class: 'row' });
			const sw = el('span', { class: 'swatch' });
			sw.style.background = s.color;
			row.append(sw, el('span', { class: 'v' }, p.tip), el('span', { class: 'n' }, s.name));
			tooltip.append(row);
		}
		tooltip.style.visibility = 'visible';
		const tw = tooltip.offsetWidth;
		tooltip.style.left = Math.min(ev.clientX + 14, window.innerWidth - tw - 8) + 'px';
		tooltip.style.top = ev.clientY + 14 + 'px';
	});
	svg.addEventListener('pointerleave', () => {
		cross.style.visibility = 'hidden';
		tooltip.style.visibility = 'hidden';
	});

	card.append(svg);
	if (spec.series.length > 1) {
		const legend = el('div', { class: 'legend' });
		for (const s of spec.series) {
			const key = el('span', { class: 'key' });
			const sw = el('span', { class: 'swatch' });
			sw.style.background = s.color;
			key.append(sw, document.createTextNode(s.name));
			legend.append(key);
		}
		card.append(legend);
	}
}

function tableView(card, headers, rows) {
	const details = el('details');
	details.append(el('summary', {}, 'Data table'));
	const table = el('table');
	const tr = el('tr');
	for (const h of headers) tr.append(el('th', {}, h));
	table.append(tr);
	for (const row of rows) {
		const tr = el('tr');
		for (const cell of row) tr.append(el('td', {}, cell));
		table.append(tr);
	}
	details.append(table);
	card.append(details);
}

function linScale(d0, d1, p0, p1) {
	return (v) => p0 + ((v - d0) / (d1 - d0 || 1)) * (p1 - p0);
}

// "Nice" y ticks over [0, max] — 3 lines, clean numbers.
function niceTicks(max) {
	const raw = max / 3;
	const mag = Math.pow(10, Math.floor(Math.log10(raw)));
	const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
	const ticks = [];
	for (let v = step; v <= max * 1.001; v += step) ticks.push(v);
	return ticks;
}

const families = new Map(); // family -> [{param, id, mean}]
for (const r of latest.results) {
	const { family, param } = familyOf(r.id);
	if (param === null) continue;
	if (!families.has(family)) families.set(family, []);
	families.get(family).push({ param, id: r.id, mean: r.mean_ns });
}
const scaling = document.getElementById('scaling');
let anyScaling = false;
for (const [family, pts] of [...families.entries()].sort()) {
	if (pts.length < 2) continue;
	anyScaling = true;
	pts.sort((a, b) => a.param - b.param);
	const card = el('div', { class: 'card' });
	card.append(el('h3', {}, family));

	const logX = pts[0].param > 0;
	const xVals = pts.map((p) => (logX ? Math.log10(p.param) : p.param));
	const yMax = Math.max(...pts.map((p) => p.mean));
	const yTicksV = niceTicks(yMax);
	const xOf = linScale(Math.min(...xVals), Math.max(...xVals), PAD.l + 8, W - PAD.r - 8);
	const yOf = linScale(0, yTicksV.at(-1), H - PAD.b, PAD.t);

	const first = pts[0], last = pts.at(-1);
	// Growth exponent over the positive sizes (a zero smallest size, e.g.
	// doc_open's empty tail, can't anchor a log ratio but must not
	// suppress the exponent — superlinear replay is exactly the bug this
	// card exists to catch).
	const pos = pts.filter((p) => p.param > 0 && p.mean > 0);
	let exp = pos.length >= 2
		? Math.log(pos.at(-1).mean / pos[0].mean) / Math.log(pos.at(-1).param / pos[0].param)
		: null;
	if (exp !== null && Math.abs(exp) < 0.005) exp = 0; // avoid "-0.00"
	card.insertBefore(
		el('div', { class: 'meta' },
			(exp !== null ? '≈ O(n^' + exp.toFixed(2) + ') observed · ' : '') +
			fmtNs(first.mean) + ' @ ' + first.param + ' → ' + fmtNs(last.mean) + ' @ ' + last.param),
		null
	);

	renderChart(card, {
		series: [{
			name: family,
			color: SERIES_VARS[0],
			pts: pts.map((p, i) => ({ x: xVals[i], y: p.mean, tip: fmtNs(p.mean) }))
		}],
		xTicks: pts.map((p, i) => ({ x: xVals[i], label: String(p.param) })),
		yTicks: yTicksV.map((v) => ({ y: v, label: fmtNs(v) })),
		xOf, yOf,
		tipHeader: (x) => 'size ' + pts[xVals.indexOf(x)].param
	});
	tableView(card, ['size', 'mean'], pts.map((p) => [String(p.param), fmtNs(p.mean)]));
	scaling.append(card);
}
if (!anyScaling) scaling.append(el('div', { class: 'empty' }, 'No parameterized benchmarks in the latest run.'));

const trendFamilies = new Map(); // family -> Map(param -> [{ri, mean}])
for (const [id, hist] of byIdHistory) {
	const { family, param } = familyOf(id);
	if (!trendFamilies.has(family)) trendFamilies.set(family, new Map());
	trendFamilies.get(family).set(param, hist);
}
const trends = document.getElementById('trends');
for (const [family, byParam] of [...trendFamilies.entries()].sort()) {
	const card = el('div', { class: 'card' });
	card.append(el('h3', {}, family));
	const params = [...byParam.keys()].sort((a, b) => (a ?? 0) - (b ?? 0));

	const series = params.map((param, i) => {
		const hist = byParam.get(param);
		const base = hist[0].mean;
		return {
			name: param === null ? family.split('/').at(-1) : String(param),
			color: SERIES_VARS[i % SERIES_VARS.length],
			pts: hist.map((h) => ({
				x: h.ri,
				y: base > 0 ? (h.mean / base) * 100 : 100,
				tip: fmtNs(h.mean),
				mean: h.mean
			}))
		};
	});

	const yMax = Math.max(120, ...series.flatMap((s) => s.pts.map((p) => p.y)));
	const yTicksV = niceTicks(yMax);
	const xOf = linScale(0, RUNS.length - 1, PAD.l + 8, W - PAD.r - 8);
	const yOf = linScale(0, yTicksV.at(-1), H - PAD.b, PAD.t);
	const step = Math.max(1, Math.ceil(RUNS.length / 6));
	const xTicks = RUNS.map((run, ri) => ({ x: ri, label: run.rev || String(ri) }))
		.filter((t, i) => i % step === 0 || i === RUNS.length - 1);

	renderChart(card, {
		series,
		xTicks,
		yTicks: yTicksV.map((v) => ({ y: v, label: String(Math.round(v)) })),
		xOf, yOf,
		tipHeader: (ri) => runLabel(RUNS[ri])
	});
	tableView(
		card,
		['run', ...series.map((s) => s.name)],
		RUNS.map((run, ri) => [
			runLabel(run),
			...series.map((s) => {
				const p = s.pts.find((p) => p.x === ri);
				return p ? fmtNs(p.mean) : '—';
			})
		])
	);
	trends.append(card);
}

const hosts = [...new Set(RUNS.map((r) => r.host + ' (' + r.cpu + ')'))];
const foot = document.getElementById('foot');
foot.append(el('div', {}, 'History: ' + ${JSON.stringify(historyPath)} + ' · runs marked * were recorded from a dirty tree.'));
if (hosts.length > 1) {
	foot.append(el('div', {}, '⚠ History mixes machines — cross-host comparisons are not meaningful: ' + hosts.join(', ')));
} else {
	foot.append(el('div', {}, 'Machine: ' + hosts[0]));
}
</script>
</body>
</html>
`;

writeFileSync(outPath, page);
// stdout must be only the path; run.sh reads it.
console.error(`report: ${runs.length} runs, ${runs.at(-1).results.length} benchmarks`);
console.log(outPath);
