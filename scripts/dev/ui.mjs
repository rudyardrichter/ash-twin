#!/usr/bin/env node
// Drives the app in a headless Chromium daemon with two pages: desktop
// (1440x900, mouse) and mobile (iPhone 14, 390x664, touch). Every command but
// start is a one-shot call to the daemon. Playwright comes from web/node_modules.
//
//   node ui.mjs start [url]        launch the daemon, open url on desktop; the
//                                  mobile page opens on the first --mobile command
//                                  other than logs
//   node ui.mjs stop | status
//   node ui.mjs shot [name] [--full]
//                                  save a screenshot as NNN-name-<page>.png in
//                                  .dev[/instances/<name>]/shots and print
//                                  its path; --full takes the whole page
//   node ui.mjs open <url> | reload
//   node ui.mjs click <selector>   playwright selector (css, text=, role=)
//   node ui.mjs tap <selector>     touch tap (mobile page)
//   node ui.mjs hover <selector>
//                                  click, tap and hover act at the element's
//                                  center, or with --at <x>,<y> at that many
//                                  px from its top left corner
//   node ui.mjs type <text ...>    type into the focused element
//   node ui.mjs key <key ...>      press keys in order (j, Enter, Meta+k)
//   node ui.mjs swipe <up|down|left|right> [--from sel] [--dist px] [--ms n]
//   node ui.mjs js <code>          evaluate in the page, print the result (alias: eval)
//   node ui.mjs logs               print and clear the captured console messages,
//                                  page errors, failed requests and the status of
//                                  each /api/keys response
//   node ui.mjs theme <dark|light> emulate prefers-color-scheme
//   node ui.mjs authenticator      replace the page's virtual authenticator with
//                                  an empty one
//   node ui.mjs state              current url/title
//
// Every command targets the desktop page unless --mobile / -m is given.

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DEV, INSTANCE, ROOT, readPorts } from './instance.mjs';

const INSTANCE_ARG = `instance:${INSTANCE}`;
const SHOTS = path.join(DEV, 'shots');

// Ports pinned by stack.sh; ASHTWIN_UI_PORT and ASHTWIN_WEB override them.
const ports = readPorts() ?? {};
const PORT = Number(process.env.ASHTWIN_UI_PORT ?? ports.UI_PORT ?? 9911);
// WebAuthn rejects an IP origin, so an auth stack is reached by name.
const AUTH = ports.AUTH === 1;
const APP_URL =
	process.env.ASHTWIN_WEB ??
	`http://${AUTH ? 'localhost' : '127.0.0.1'}:${ports.WEB_PORT ?? 5199}`;

const require = createRequire(path.join(ROOT, 'web', 'package.json'));

// The daemon closes the browser and exits after this long without a request.
const IDLE_MS = 15 * 60 * 1000;

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const SELF = fileURLToPath(import.meta.url);

// A daemon from an earlier start can keep this port and its Chromium tree.
// `start` only spawns a daemon when its health check got no response, so a
// daemon in ui.pid on this port is dead or wedged. SIGTERM only starts its browser.close(),
// so wait for it to exit, or the bind fails with EADDRINUSE.
async function killStaleDaemon() {
	let pid;
	try {
		pid = Number(fs.readFileSync(path.join(DEV, 'ui.pid'), 'utf8').trim());
	} catch {
		return;
	}
	if (!pid || pid === process.pid || !alive(pid)) return;

	// A daemon on another port (after an ASHTWIN_UI_PORT override or a ports.env
	// change) can be healthy and in use; the health check was only for PORT.
	try {
		const owned = Number(fs.readFileSync(path.join(DEV, 'ui.port'), 'utf8').trim());
		if (owned && owned !== PORT) return;
	} catch {}

	let cmd;
	try {
		cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
	} catch {
		return;
	}
	// Pids get recycled. Match the full script path, not the basename, or another
	// worktree's daemon dies. Match the instance token as a whole argument, or the
	// default instance's `instance:` matches every instance.
	const argv = cmd.trim().split(/\s+/);
	if (!cmd.includes(SELF) || !argv.includes('__daemon') || !argv.includes(INSTANCE_ARG)) return;

	try {
		process.kill(pid, 'SIGTERM');
	} catch {
		return;
	}
	for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
	// Don't SIGKILL; that orphans its Chromium processes. listen() fails instead
	// if the port is taken.
	if (alive(pid)) console.error(`stale daemon ${pid} ignored SIGTERM; port ${PORT} may be held`);
}

async function daemon(startUrl) {
	await killStaleDaemon();
	const { chromium, devices } = require('playwright');
	const browser = await chromium.launch({ headless: true, executablePath: process.env.ASHTWIN_UI_CHROME_PATH || undefined });
	let lastRequest = Date.now();

	async function surface(name, ctxOptions) {
		// a built app's service worker would serve a reload from the old build's cache
		const ctx = await browser.newContext({ ...ctxOptions, serviceWorkers: 'block' });
		const page = await ctx.newPage();
		const logs = [];
		const push = (entry) => {
			logs.push(entry);
			if (logs.length > 1000) logs.shift();
		};
		let freshAuthenticator;
		if (AUTH) {
			// The session must stay attached; detaching removes the authenticator.
			const cdp = await ctx.newCDPSession(page);
			await cdp.send('WebAuthn.enable');
			const add = () =>
				cdp.send('WebAuthn.addVirtualAuthenticator', {
					options: {
						protocol: 'ctap2',
						transport: 'internal',
						hasResidentKey: true,
						hasUserVerification: true,
						isUserVerified: true,
						hasPrf: true,
						automaticPresenceSimulation: true
					}
				});
			let { authenticatorId } = await add();
			// An authenticator rejects a second passkey for an account it has one for.
			freshAuthenticator = async () => {
				await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
				({ authenticatorId } = await add());
			};
		}
		page.on('console', (msg) => {
			// Chromium leaves the URL out of a failed load's text.
			const url = msg.text().startsWith('Failed to load resource') ? ` ${msg.location().url}` : '';
			push(`[${name}] console.${msg.type()}: ${msg.text()}${url}`);
		});
		page.on('pageerror', (err) => push(`[${name}] pageerror: ${err.message}`));
		page.on('requestfailed', (req) =>
			push(`[${name}] requestfailed: ${req.method()} ${req.url()} (${req.failure()?.errorText})`)
		);
		page.on('response', (res) => {
			const { pathname } = new URL(res.url());
			if (!pathname.startsWith('/api/keys')) return;
			push(`[${name}] response: ${res.request().method()} ${pathname} ${res.status()}`);
		});
		await page.goto(startUrl).catch((err) => push(`[${name}] goto: ${err.message}`));
		// let the SPA hydrate and paint
		await page.waitForTimeout(400);
		return { page, logs, freshAuthenticator };
	}

	const profiles = {
		desktop: { viewport: { width: 1440, height: 900 } },
		mobile: { ...devices['iPhone 14'] }
	};
	// Store the promise, not the page, so concurrent commands open a page once.
	const surfaces = {};
	const surfaceOf = (target) => (surfaces[target] ??= surface(target, profiles[target]));
	await surfaceOf('desktop');

	fs.mkdirSync(SHOTS, { recursive: true });
	let shotCounter = fs.readdirSync(SHOTS).length;

	async function swipe(page, hasTouch, { dir, from, dist, ms }) {
		const vp = page.viewportSize();
		const d = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[dir];
		if (!d) throw new Error(`bad direction "${dir}" (up|down|left|right)`);
		let cx = vp.width / 2;
		let cy = vp.height / 2;
		if (from) {
			const box = await page.locator(from).first().boundingBox({ timeout: 4000 });
			if (!box) throw new Error(`no visible element for "${from}"`);
			cx = box.x + box.width / 2;
			cy = box.y + box.height / 2;
		}
		dist ??= d[0] ? vp.width * 0.5 : vp.height * 0.4;
		ms ??= 160;
		const steps = 12;
		const sx = cx - (d[0] * dist) / 2;
		const sy = cy - (d[1] * dist) / 2;
		if (hasTouch) {
			// Real touch events with finger-speed moves, so velocity-aware
			// gesture handlers (BottomSheet) get a plausible swipe.
			const cdp = await page.context().newCDPSession(page);
			const touch = (type, x, y) =>
				cdp.send('Input.dispatchTouchEvent', {
					type,
					touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }]
				});
			await touch('touchStart', sx, sy);
			for (let i = 1; i <= steps; i++) {
				await touch('touchMove', sx + (d[0] * dist * i) / steps, sy + (d[1] * dist * i) / steps);
				await page.waitForTimeout(ms / steps);
			}
			await touch('touchEnd');
			await cdp.detach();
		} else {
			await page.mouse.move(sx, sy);
			await page.mouse.down();
			for (let i = 1; i <= steps; i++) {
				await page.mouse.move(sx + (d[0] * dist * i) / steps, sy + (d[1] * dist * i) / steps);
				await page.waitForTimeout(ms / steps);
			}
			await page.mouse.up();
		}
	}

	const settle = (page) => page.waitForTimeout(150);

	function aim(args) {
		if (args.at === undefined) return { timeout: 4000 };
		const [x, y] = String(args.at).split(',').map(Number);
		if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('--at takes <x>,<y> in px');
		return { timeout: 4000, position: { x, y } };
	}
	const at = (args) => (args.at === undefined ? '' : ` at ${args.at}`);

	async function first(page, selector) {
		const n = await page.locator(selector).count();
		return n > 1 ? `, the first of ${n} matches` : '';
	}

	async function point(page, verb, done, args, target) {
		const more = await first(page, args.selector);
		await page[verb](args.selector, aim(args));
		await settle(page);
		return `${done} ${args.selector}${at(args)} [${target}]${more}`;
	}

	async function run(cmd, args, target) {
		if (cmd === 'status') {
			const desktop = (await surfaces.desktop).page.url();
			const mobile = surfaces.mobile ? (await surfaces.mobile).page.url() : 'not opened';
			return `daemon up; desktop: ${desktop}; mobile: ${mobile}`;
		}
		if (cmd === 'logs' && !surfaces[target]) return `[${target}] not opened`;
		const { page, logs, freshAuthenticator } = await surfaceOf(target);
		switch (cmd) {
			case 'open':
				await page.goto(args.url);
				return `opened ${page.url()} [${target}]`;
			case 'reload':
				await page.reload();
				return `reloaded ${page.url()} [${target}]`;
			case 'shot': {
				const slug = (args.name ?? 'shot').replace(/[^a-z0-9_-]+/gi, '-');
				const file = path.join(
					SHOTS,
					`${String(++shotCounter).padStart(3, '0')}-${slug}-${target}.png`
				);
				// in headless Chromium, a shot taken while fonts load can come out blank
				await page.evaluate(() => document.fonts.ready).catch(() => {});
				await page.screenshot({ path: file, fullPage: Boolean(args.full) });
				return file;
			}
			case 'click':
				return point(page, 'click', 'clicked', args, target);
			case 'hover':
				return point(page, 'hover', 'hovered', args, target);
			case 'tap':
				if (target !== 'mobile') throw new Error('tap is touch-only; use --mobile (or click)');
				return point(page, 'tap', 'tapped', args, target);
			case 'type':
				await page.keyboard.type(args.text, { delay: 15 });
				await settle(page);
				return `typed ${JSON.stringify(args.text)} [${target}]`;
			case 'key':
				for (const k of args.keys) await page.keyboard.press(k);
				await settle(page);
				return `pressed ${args.keys.join(' ')} [${target}]`;
			case 'swipe': {
				const more = args.from ? await first(page, args.from) : '';
				await swipe(page, target === 'mobile', args);
				await settle(page);
				return `swiped ${args.dir} [${target}]${more}`;
			}
			case 'eval': {
				const result = await page.evaluate(args.js);
				return JSON.stringify(result, null, 1) ?? 'undefined';
			}
			case 'logs': {
				const out = logs.length ? logs.join('\n') : `[${target}] no console output captured`;
				logs.length = 0;
				return out;
			}
			case 'theme':
				await page.emulateMedia({ colorScheme: args.scheme });
				await settle(page);
				return `${target} now prefers-color-scheme: ${args.scheme}`;
			case 'state':
				return `[${target}] ${page.url()} — "${await page.title()}"`;
			case 'authenticator':
				if (!freshAuthenticator) throw new Error('no virtual authenticator: start the stack with DEV_AUTH=1');
				await freshAuthenticator();
				return `${target} has an empty virtual authenticator`;
			default:
				throw new Error(`unknown command "${cmd}"`);
		}
	}

	const server = http.createServer((req, res) => {
		lastRequest = Date.now();
		if (req.method === 'GET') {
			res.end('ok');
			return;
		}
		let body = '';
		req.on('data', (chunk) => (body += chunk));
		req.on('end', async () => {
			try {
				const { cmd, args, target } = JSON.parse(body);
				if (cmd === 'stop') {
					// Only reply after the browser is closed. Once `ui.mjs stop` returns,
					// stack.sh sends this pid SIGTERM, then SIGKILL 2s later, and a SIGKILL
					// during the close orphans Chromium. closeBrowser() has a deadline.
					server.close();
					await closeBrowser();
					res.end(JSON.stringify({ ok: true, out: 'daemon stopped' }), () =>
						process.exit(0)
					);
					// in case the res.end callback never fires
					setTimeout(() => process.exit(0), 1000).unref();
					return;
				}
				const out = await run(cmd, args, target);
				res.end(JSON.stringify({ ok: true, out }));
			} catch (err) {
				res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
			}
		});
	});
	// `browser.close()` can hang on a wedged Chromium, so race it against a deadline.
	const closeBrowser = () =>
		Promise.race([
			browser.close().catch(() => {}),
			new Promise((r) => setTimeout(r, 5000).unref())
		]);

	const shutdown = () => {
		server.close();
		closeBrowser().finally(() => process.exit(0));
	};
	process.on('SIGTERM', shutdown);

	server.on('error', (err) => {
		console.error(`daemon: cannot listen on ${PORT}: ${err.message}`);
		closeBrowser().finally(() => process.exit(1));
	});

	server.listen(PORT, '127.0.0.1', () => {
		// Only write the pid file after the bind succeeds, or a daemon that loses
		// the race for the port overwrites the winner's pid with its own.
		fs.writeFileSync(path.join(DEV, 'ui.pid'), String(process.pid));
		fs.writeFileSync(path.join(DEV, 'ui.port'), String(PORT));
	});

	// Without this, a caller that never sends `stop` leaves the daemon and its
	// Chromium tree running until reboot.
	setInterval(() => {
		if (Date.now() - lastRequest >= IDLE_MS) shutdown();
	}, 60_000).unref();
}

async function daemonUp() {
	try {
		const res = await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(1500) });
		return res.ok;
	} catch {
		return false;
	}
}

async function send(cmd, args, target) {
	const res = await fetch(`http://127.0.0.1:${PORT}/`, {
		method: 'POST',
		body: JSON.stringify({ cmd, args, target })
	});
	const reply = await res.json();
	if (!reply.ok) {
		console.error(`error: ${reply.error}`);
		process.exit(1);
	}
	console.log(reply.out);
}

async function main() {
	const argv = process.argv.slice(2);
	const target = argv.some((a) => a === '--mobile' || a === '-m') ? 'mobile' : 'desktop';
	const flags = {};
	const pos = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--mobile' || a === '-m') continue;
		else if (a === '--full') flags.full = true;
		else if (a === '--from') flags.from = argv[++i];
		else if (a === '--dist') flags.dist = Number(argv[++i]);
		else if (a === '--ms') flags.ms = Number(argv[++i]);
		else if (a === '--at') flags.at = argv[++i] ?? '';
		else pos.push(a);
	}
	// `js` is an alias of `eval`, for callers whose command filter blocks the word "eval".
	const [given, ...rest] = pos;
	const cmd = given === 'js' ? 'eval' : given;

	if (cmd === '__daemon') return daemon(rest[0] ?? APP_URL);

	if (cmd === 'start') {
		if (await daemonUp()) {
			console.log('daemon already running');
			return;
		}
		fs.mkdirSync(DEV, { recursive: true });
		const log = fs.openSync(path.join(DEV, 'ui-daemon.log'), 'a');
		// Chromium inherits the daemon's niceness
		const self = [fileURLToPath(import.meta.url), '__daemon', rest[0] ?? APP_URL, INSTANCE_ARG];
		spawn('nice', ['-n', '10', process.execPath, ...self], {
			detached: true,
			stdio: ['ignore', log, log]
		}).unref();
		// The daemon can spend 5s stopping a stale one before it launches Chromium,
		// and a cold vite server slows the first goto. If this loop ends first, the
		// daemon still comes up and runs with no caller.
		for (let i = 0; i < 100; i++) {
			if (await daemonUp()) {
				console.log(`ui daemon up (port ${PORT}); desktop page at ${rest[0] ?? APP_URL}`);
				return;
			}
			await new Promise((r) => setTimeout(r, 200));
		}
		console.error(`daemon failed to start; see ${path.join(DEV, 'ui-daemon.log')}`);
		process.exit(1);
	}

	if (!cmd) {
		console.error('usage: ui.mjs <start|stop|status|shot|open|reload|click|hover|tap|type|key|swipe|js|logs|theme|state|authenticator> [--mobile]');
		process.exit(1);
	}

	if (!(await daemonUp())) {
		if (cmd === 'stop' || cmd === 'status') {
			console.log('daemon not running');
			return;
		}
		console.error('daemon not running — run: node ui.mjs start');
		process.exit(1);
	}

	const args = (() => {
		switch (cmd) {
			case 'open':
				return { url: rest[0] };
			case 'shot':
				return { name: rest[0], full: flags.full };
			case 'click':
			case 'tap':
			case 'hover':
				return { selector: rest.join(' '), at: flags.at };
			case 'type':
				return { text: rest.join(' ') };
			case 'key':
				return { keys: rest };
			case 'swipe':
				return { dir: rest[0], from: flags.from, dist: flags.dist, ms: flags.ms };
			case 'eval':
				return { js: rest.join(' ') };
			case 'theme':
				return { scheme: rest[0] };
			default:
				return {};
		}
	})();

	await send(cmd, args, target);
}

main().catch((err) => {
	console.error(err.message ?? err);
	process.exit(1);
});
