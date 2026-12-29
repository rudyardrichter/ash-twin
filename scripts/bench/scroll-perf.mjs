#!/usr/bin/env node
// Run against a dev stack (scripts/dev/stack.sh start).
// `--jitless` also turns WebAssembly off.

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(ROOT, 'web', 'package.json'));
const { chromium } = require('playwright');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, dflt) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : dflt;
};
const CORPUS = opt('corpus', 'seed');
const JITLESS = flag('jitless');
const RUNS = Number(opt('runs', 3));
const DPR = Number(opt('dpr', 1));
const TRACE_DIR = opt('trace', null);
const PROFILE_DIR = opt('profile', null);
const JSON_OUT = opt('json', null);

function webUrl() {
	if (process.env.ASHTWIN_WEB) return process.env.ASHTWIN_WEB;
	const env = fs.readFileSync(path.join(ROOT, '.dev', 'ports.env'), 'utf8');
	return `http://127.0.0.1:${env.match(/^WEB_PORT=(\d+)$/m)[1]}`;
}
const WEB = webUrl();


const WORDS =
	'the stack keeps every open note in reach and a gutter of folders holds the rest while a window of reading panes slides across them'.split(
		' '
	);
function prose(seed, n) {
	let s = seed;
	const out = [];
	for (let i = 0; i < n; i++) {
		s = (s * 1103515245 + 12345) & 0x7fffffff;
		out.push(WORDS[s % WORDS.length]);
	}
	return out.join(' ');
}
function longBody(k) {
	const parts = [];
	for (let i = 0; i < 40; i++) {
		if (i % 7 === 3) parts.push(`- ${prose(i, 14)}\n- ${prose(i + 1, 18)}\n  - ${prose(i + 2, 9)}`);
		else if (i % 9 === 5) parts.push(`## Section ${i}`);
		else
			parts.push(
				prose(k * 100 + i, 70 + ((k + i) % 5) * 12)
					.replace(/ reach /, ' **reach** ')
					.replace(/ folders /, ' [[Evergreen notes]] ')
			);
	}
	return parts.join('\n\n');
}

async function api(method, p, body) {
	const r = await fetch(`${WEB}${p}`, {
		method,
		headers: { 'Content-Type': 'application/json' },
		body: body ? JSON.stringify(body) : undefined
	});
	if (!r.ok && r.status !== 409) throw new Error(`${method} ${p} answered ${r.status}`);
	return r.status === 409 ? null : r.json();
}

async function paneIds() {
	const long = (n) => n.title.startsWith('Long note ');
	if (CORPUS === 'large')
		for (let k = 0; k < 12; k++)
			await api('POST', '/api/notes', { title: `Long note ${k}`, body: longBody(k) });
	const { notes } = await api('GET', '/api/notes');
	const pick =
		CORPUS === 'large'
			? notes.filter(long).sort((a, b) => a.title.localeCompare(b.title, 'en', { numeric: true }))
			: notes.filter((n) => !long(n)).sort((a, b) => a.created_at.localeCompare(b.created_at));
	return pick.map((n) => n.id);
}


const q = (xs, p) => {
	if (!xs.length) return 0;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const r1 = (x) => Math.round(x * 10) / 10;

/** Events of one kind nest (RunTask contains ThreadControllerImpl::RunTask). */
function outermost(list) {
	const out = [];
	let end = -Infinity;
	for (const e of [...list].sort((a, b) => a.ts - b.ts)) {
		if (e.ts < end) continue;
		out.push(e);
		end = e.ts + (e.dur ?? 0);
	}
	return out;
}

function traceFrames(events) {
	const main = new Set();
	for (const e of events)
		if (e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain')
			main.add(`${e.pid}:${e.tid}`);
	const onMain = events.filter((e) => main.has(`${e.pid}:${e.tid}`));
	const begins = onMain
		.filter((e) => e.name === 'BeginMainThreadFrame')
		.map((e) => e.ts)
		.sort((a, b) => a - b);
	const byName = {};
	for (const e of onMain) if (e.ph === 'X') (byName[e.name] ??= []).push(e);
	const of = (...names) => outermost(names.flatMap((n) => byName[n] ?? []));
	const ms = (list) => r1(sum(list.map((e) => e.dur ?? 0)) / 1000);
	const tasks = of('RunTask', 'ThreadControllerImpl::RunTask');
	const busy = [];
	for (let i = 0; i + 1 < begins.length; i++) {
		const [a, b] = [begins[i], begins[i + 1]];
		let t = 0;
		for (const task of tasks) {
			const s = Math.max(a, task.ts);
			const e = Math.min(b, task.ts + (task.dur ?? 0));
			if (e > s) t += e - s;
		}
		busy.push(t / 1000);
	}
	return {
		frames: busy.length,
		busyP50: r1(q(busy, 0.5)),
		busyP95: r1(q(busy, 0.95)),
		busyMax: r1(Math.max(0, ...busy)),
		over16: busy.filter((b) => b > 16.7).length,
		script: ms(of('FunctionCall', 'EvaluateScript', 'TimerFire', 'FireAnimationFrame', 'EventDispatch', 'RunMicrotasks')),
		style: ms(of('UpdateLayoutTree')),
		layout: ms(of('Layout')),
		paint: ms(of('PrePaint', 'Paint', 'Layerize', 'Commit')),
		gc: ms(of('MinorGC', 'MajorGC')),
		styleElements: sum((byName.UpdateLayoutTree ?? []).map((e) => e.args?.elementCount ?? 0)),
		layoutObjects: sum((byName.Layout ?? []).map((e) => e.args?.beginData?.dirtyObjects ?? 0))
	};
}

function hotFunctions(profile, top = 25) {
	const self = new Map();
	const byId = new Map(profile.nodes.map((n) => [n.id, n]));
	for (let i = 0; i < profile.samples.length; i++) {
		const cf = byId.get(profile.samples[i]).callFrame;
		const key = `${cf.functionName || '(anon)'} ${cf.url.split('/').pop()}:${cf.lineNumber + 1}:${cf.columnNumber + 1}`;
		self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[i] ?? 0));
	}
	return [...self.entries()]
		.filter(([k]) => !k.startsWith('(idle)') && !k.startsWith('(program)'))
		.sort((a, b) => b[1] - a[1])
		.slice(0, top)
		.map(([k, us]) => `${r1(us / 1000).toString().padStart(8)} ms  ${k}`);
}


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The fingers' deltas, then the OS inertia tail. */
function swipeDeltas(dir) {
	const out = [3, 8, 14, 20, 24, 26, 26, 25, 24, 22].map((d) => d * dir);
	for (let d = 22; d > 0.8; ) {
		d *= 0.95;
		out.push((Math.round(d * 10) / 10) * dir);
	}
	return out;
}

/** Sends a swipe on a fixed 8ms clock, as a 120Hz trackpad does. */
async function swipe(cdp, x, y, dir) {
	const ds = swipeDeltas(dir);
	const t0 = performance.now();
	const sent = [];
	for (let i = 0; i < ds.length; i++) {
		const wait = t0 + i * 8 - performance.now();
		if (wait > 1) await sleep(wait);
		// CDP only acks a wheel after a frame, so awaiting it would slow the clock
		sent.push(
			cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: ds[i], deltaY: 0 })
		);
	}
	await Promise.all(sent);
}

async function key(cdp, k) {
	const code = `Key${k.toUpperCase()}`;
	const vk = k.toUpperCase().charCodeAt(0);
	await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, text: k, windowsVirtualKeyCode: vk });
	await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
}


/** Runs in the page. */
function recorder() {
	const rec = (window.__perf = { on: false, frames: [], long: [], loaf: [], lat: [] });
	// Measures from an input to the frame after the one that drew its response.
	const answer = (e) => {
		if (!rec.on) return;
		const t = e.timeStamp;
		requestAnimationFrame(() => requestAnimationFrame((t2) => rec.lat.push(t2 - t)));
	};
	let lastWheel = -Infinity;
	addEventListener('keydown', answer, true);
	addEventListener(
		'wheel',
		(e) => {
			if (e.timeStamp - lastWheel > 200) answer(e);
			lastWheel = e.timeStamp;
		},
		{ capture: true, passive: true }
	);
	const loop = (t) => {
		if (rec.on) rec.frames.push(t);
		requestAnimationFrame(loop);
	};
	requestAnimationFrame(loop);
	new PerformanceObserver((l) => {
		if (rec.on) for (const e of l.getEntries()) rec.long.push(e.duration);
	}).observe({ type: 'longtask' });
	new PerformanceObserver((l) => {
		if (!rec.on) return;
		for (const e of l.getEntries())
			rec.loaf.push({
				d: e.duration,
				scripts: e.scripts.map((s) => ({
					d: s.duration,
					what: `${s.invoker} ${s.sourceFunctionName}@${(s.sourceURL || '').split('/').pop()}:${s.sourceCharPosition}`
				}))
			});
	}).observe({ type: 'long-animation-frame' });
}

async function measure(page, cdp, browser, name, act, last) {
	const metrics = async () =>
		Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
	await cdp.send('Performance.enable');
	const before = await metrics();
	const profiling = PROFILE_DIR && last;
	if (last)
		await browser.startTracing(page, {
			categories: [
				'devtools.timeline',
				'disabled-by-default-devtools.timeline',
				'disabled-by-default-devtools.timeline.frame',
				'toplevel',
				'v8'
			]
		});
	if (profiling) {
		await cdp.send('Profiler.enable');
		await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
		await cdp.send('Profiler.start');
	}
	await page.evaluate(() => Object.assign(window.__perf, { on: true, frames: [], long: [], loaf: [], lat: [] }));
	await act();
	const rec = await page.evaluate(() => {
		window.__perf.on = false;
		return window.__perf;
	});
	let hot = null;
	if (profiling) {
		const { profile } = await cdp.send('Profiler.stop');
		fs.mkdirSync(PROFILE_DIR, { recursive: true });
		fs.writeFileSync(path.join(PROFILE_DIR, `${name}.cpuprofile`), JSON.stringify(profile));
		hot = hotFunctions(profile);
	}
	let trace = null;
	if (last) {
		const buf = await browser.stopTracing();
		if (TRACE_DIR) {
			fs.mkdirSync(TRACE_DIR, { recursive: true });
			fs.writeFileSync(path.join(TRACE_DIR, `${name}.json`), buf);
		}
		const parsed = JSON.parse(buf.toString());
		trace = traceFrames(parsed.traceEvents ?? parsed);
	}
	const after = await metrics();
	const d = (k) => r1((after[k] - before[k]) * 1000);
	const iv = rec.frames.slice(1).map((t, i) => t - rec.frames[i]);
	return {
		frames: iv.length,
		dropped: iv.filter((x) => x > 25).length,
		frameMax: r1(Math.max(0, ...iv)),
		scriptMs: d('ScriptDuration'),
		styleMs: d('RecalcStyleDuration'),
		layoutMs: d('LayoutDuration'),
		longTasks: rec.long.length,
		longTaskMax: r1(Math.max(0, ...rec.long)),
		latP50: r1(q(rec.lat, 0.5)),
		latMax: r1(Math.max(0, ...rec.lat)),
		worstFrames: rec.loaf
			.sort((a, b) => b.d - a.d)
			.slice(0, 3)
			.map((l) => ({
				ms: r1(l.d),
				scripts: l.scripts
					.sort((a, b) => b.d - a.d)
					.slice(0, 3)
					.map((s) => `${r1(s.d)}ms ${s.what}`)
			})),
		trace,
		hot
	};
}

async function main() {
	const ids = await paneIds();
	const browser = await chromium.launch({
		channel: 'chromium',
		headless: true,
		args: JITLESS ? ['--js-flags=--jitless'] : []
	});
	const ctx = await browser.newContext({
		viewport: { width: 1440, height: 900 },
		deviceScaleFactor: DPR,
		serviceWorkers: 'block'
	});
	const view = JSON.stringify({
		panes: ids.map((id) => ({ type: 'note', id, cur: 0, closed: [] })),
		focus: 0,
		ws: 0
	});
	await ctx.addInitScript((v) => {
		if (!sessionStorage.getItem('ashtwin-view')) sessionStorage.setItem('ashtwin-view', v);
		// h and l only step the window with vim keys on
		localStorage.setItem('ashtwin-vim', 'on');
	}, view);
	await ctx.addInitScript(recorder);
	const page = await ctx.newPage();
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	page.on('console', (m) => {
		if (m.type() === 'error') errors.push(m.text());
	});
	await page.goto(WEB);
	await page.waitForFunction((n) => document.querySelectorAll('#stack > .pane').length === n, ids.length);
	await page.waitForFunction(() => document.querySelectorAll('#stack .body p').length > 0);
	await sleep(2500);
	const N = ids.length;
	const open = () =>
		page.evaluate(() =>
			[...document.querySelectorAll('#stack > .pane:not(.folder)')].map((p) => Number(p.dataset.idx))
		);
	const k = (await open()).length;
	const steps = Math.min(5, N - k);
	const env = {
		corpus: CORPUS,
		jitless: JITLESS,
		webAssembly: await page.evaluate(() => typeof WebAssembly === 'object'),
		dpr: DPR,
		panes: N,
		window: k,
		steps
	};
	const cdp = await ctx.newCDPSession(page);
	const box = await page.locator('#stack').boundingBox();
	const x = Math.round(box.x + box.width / 2);
	const y = Math.round(box.y + box.height / 2);
	await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });

	const results = { env, swipe: [], keys: [], landed: [] };
	const label = `${CORPUS}${JITLESS ? '-jitless' : ''}`;
	for (let run = 0; run < RUNS; run++) {
		const last = run === RUNS - 1;
		results.swipe.push(
			await measure(page, cdp, browser, `swipe-${label}`, async () => {
				for (const dir of [1, -1]) {
					for (let i = 0; i < steps; i++) {
						await swipe(cdp, x, y, dir);
						await sleep(450);
					}
					results.landed.push(Math.min(...(await open())));
				}
			}, last)
		);
		await sleep(600);
		for (let i = 0; i < k; i++) await key(cdp, 'h');
		await sleep(400);
		results.keys.push(
			await measure(page, cdp, browser, `keys-${label}`, async () => {
				for (const kk of ['l', 'h']) {
					for (let i = 0; i < steps + k - 1; i++) {
						await key(cdp, kk);
						await sleep(320);
					}
					const at = Math.min(...(await open()));
					if (at !== (kk === 'l' ? steps : 0)) throw new Error(`${kk} left the window at ${at}`);
				}
			}, last)
		);
		await sleep(600);
	}
	await browser.close();

	console.log(JSON.stringify(env));
	const want = results.landed.map((_, i) => (i % 2 ? 0 : steps));
	if (results.landed.some((w, i) => w !== want[i]))
		console.log(`swipes landed at ${results.landed.join(' ')}, not ${want.join(' ')}`);
	for (const [name, rs] of [
		['swipe', results.swipe],
		['keys', results.keys]
	]) {
		const med = (f) => r1(q(rs.map(f), 0.5));
		console.log(
			`${name.padEnd(5)} median of ${rs.length}: script ${med((r) => r.scriptMs)} style ${med((r) => r.styleMs)} layout ${med((r) => r.layoutMs)} ms` +
				` | long tasks ${med((r) => r.longTasks)} (max ${med((r) => r.longTaskMax)} ms)` +
				` | frames over 25ms ${med((r) => r.dropped)}/${med((r) => r.frames)} (max ${med((r) => r.frameMax)} ms)` +
				` | input to next frame p50 ${med((r) => r.latP50)} max ${med((r) => r.latMax)} ms`
		);
		const { trace, hot, worstFrames } = rs.at(-1);
		if (trace)
			console.log(
				`      last run, main thread per frame: p50 ${trace.busyP50} p95 ${trace.busyP95} max ${trace.busyMax} ms, ${trace.over16}/${trace.frames} frames over 16.7ms;` +
					` script ${trace.script} style ${trace.style} layout ${trace.layout} paint ${trace.paint} gc ${trace.gc} ms;` +
					` ${trace.styleElements} elements restyled, ${trace.layoutObjects} objects laid out`
			);
		for (const f of worstFrames) console.log(`      long frame ${f.ms} ms: ${f.scripts.join('; ')}`);
		if (hot) console.log(hot.map((h) => `      ${h}`).join('\n'));
	}
	if (errors.length) console.log(`page errors:\n  ${errors.slice(0, 10).join('\n  ')}`);
	if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(results, null, 1));
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
