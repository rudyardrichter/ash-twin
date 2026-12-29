import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import { Features } from 'lightningcss';
import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import type { Adapter } from '@sveltejs/kit';
import type { Plugin } from 'vite';

import { withPolicy } from './scripts/csp.mjs';
import { withTwinsBoot } from './scripts/twins-boot.mjs';

// A '+' in this config's directory makes browser-mode vitest hang before its
// first test, leaking a Chromium tree each run; browser.connectTimeout doesn't
// end the hang. Some tools name a worktree's directory after its
// branch, with '+' for '/'. Check the config's directory, not process.cwd(); `vitest -c` can run
// from anywhere.
const CONFIG_DIR = fileURLToPath(new URL('.', import.meta.url));
const argv = process.argv;
const runningVitest = Boolean(process.env.VITEST) || /vitest/.test(argv[1] ?? '');
const selected = argv.flatMap((a, i) =>
	a === '--project' ? [argv[i + 1] ?? ''] : a.startsWith('--project=') ? [a.slice(10)] : []
);
// With no --project every project runs, and a negation such as `!server` runs client.
const clientWillRun =
	selected.length === 0 || selected.some((p) => p === 'client' || p.startsWith('!'));
if (runningVitest && clientWillRun && CONFIG_DIR.includes('+')) {
	throw new Error(
		`vitest browser mode cannot run from a path containing '+':\n  ${CONFIG_DIR}\n` +
			`It would hang forever, before running any test, leaking a Chromium tree.\n` +
			`Move the worktree to a path with no '+':\n` +
			`  git worktree move <this-worktree> <path-with-no-plus>\n` +
			`(\`--project server\` is unaffected and still works here.)`
	);
}

// the dev stack builds outside web/build, which a local server may serve
const PAGES = process.env.ASHTWIN_WEB_OUT ?? 'build';
const spa = adapter({ fallback: 'index.html', pages: PAGES });
// Inline the twins boot at build time, not in a server hook, because the app
// must stay a static SPA.
const spaWithTwins: Adapter = {
	...spa,
	async adapt(builder) {
		await spa.adapt(builder);
		const shell = `${PAGES}/index.html`;
		writeFileSync(shell, withPolicy(withTwinsBoot(readFileSync(shell, 'utf8'))));
	}
};

// Kit's service worker `build` list comes from the client manifest, and vite
// leaves a worker's file out of it. Offline, the worker then can't start.
const workersInManifest: Plugin = {
	name: 'ashtwin:workers-in-manifest',
	generateBundle: {
		// vite's plugins make the manifest and the worker's file in this hook
		order: 'post',
		handler(_, bundle) {
			const workers = Object.keys(bundle).filter((file) => file.includes('/workers/'));
			if (workers.length === 0) return;
			const manifest = bundle['.vite/manifest.json'];
			if (manifest?.type !== 'asset') throw new Error('no manifest to list the workers in');
			const entries = JSON.parse(manifest.source.toString());
			for (const file of workers) entries[file] = { file };
			manifest.source = JSON.stringify(entries);
		}
	}
};

// Raise on a machine with memory to spare; the cap is about RAM, not cores.
const envWorkers = Number(process.env.VITEST_BROWSER_WORKERS);
const BROWSER_WORKERS = Number.isInteger(envWorkers) && envWorkers > 0 ? envWorkers : 2;

// These warnings reach the console without failing the test that caused them.
// Never widen this into an allowlist; each is a bug.
const LIFECYCLE_WARNING = /state_unsafe_mutation|derived_inert/;

// ASHTWIN_API points a dev stack instance at its own server.
const API = process.env.ASHTWIN_API ?? 'http://127.0.0.1:7777';

export default defineConfig({
	// Each instance of the dev stack runs its own vite, and they would overwrite a shared
	// dependency cache.
	cacheDir: process.env.ASHTWIN_VITE_CACHE ?? 'node_modules/.vite',
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: spaWithTwins,
			// $lib/app/pwa.ts registers the service worker; its update policy
			// requires the registration, which kit's auto-register doesn't expose.
			serviceWorker: { register: false }
		}),
		workersInManifest
	],
	css: {
		// Lightning CSS lowers light-dark() to follow prefers-color-scheme alone, at
		// any target, so the color-scheme that prefs.apply() sets would do nothing.
		// Browsers before Chrome 123, Safari 17.5 and Firefox 120 resolve no colors.
		lightningcss: { exclude: Features.LightDark }
	},
	build: {
		// A woff2 under the inline limit would be base64'd into the root stylesheet,
		// and every route would then load it whatever its `unicode-range`.
		assetsInlineLimit: (file: string) => (/\.woff2?$/.test(file) ? false : undefined),
		// Above the editor chunk (CodeMirror and Yjs), which is lazy and one chunk on
		// purpose. scripts/perf-budget.sh caps the shell and each lazy chunk.
		chunkSizeWarningLimit: 600
	},
	server: {
		proxy: {
			'/api': API,
			'/sync': { target: API, ws: true },
			'/mcp': API,
			'/oauth': API,
			'/.well-known/oauth': API
		},
		// Lets `tailscale serve` front the dev server for phone testing.
		allowedHosts: ['.ts.net']
	},
	test: {
		expect: { requireAssertions: true },
		// Unpinned, vitest picks the `agent` reporter when `CLAUDECODE` is set, and
		// that reporter drops a passing test's console output before it reaches
		// onConsoleLog.
		reporters: [['default', { silent: false }]],
		// The return value only controls whether vitest prints the line, and the
		// RPC that delivers the log swallows a throw. Vitest never clears exitCode,
		// so the run fails even when its summary reads passed.
		onConsoleLog(log, _type, entity) {
			if (!LIFECYCLE_WARNING.test(log)) return;
			process.exitCode = 1;
			const where = entity && 'fullName' in entity ? entity.fullName : entity?.moduleId;
			console.error(`\nsvelte lifecycle warning fails the run: ${where ?? 'unknown test'}\n`);
		},
		projects: [
			{
				extends: './vite.config.ts',
				test: {
					name: 'client',
					browser: {
						enabled: true,
						provider: playwright(),
						instances: [{ browser: 'chromium', headless: true }]
					},
					// One worker is one Chromium page of about 150 MB.
					maxWorkers: BROWSER_WORKERS,
					// Vitest errors if two projects disagree on maxWorkers but share a
					// groupOrder.
					sequence: { groupOrder: 0 },
					include: ['src/**/*.svelte.{test,spec}.{js,ts}'],
					exclude: ['src/lib/server/**'],
					// A bench that measures reactivity must run here. The node project
					// compiles for SSR, where `$state(x)` is plain `x`.
					benchmark: { include: ['src/**/*.bench.svelte.{js,ts}'] }
				}
			},

			{
				extends: './vite.config.ts',
				test: {
					name: 'server',
					environment: 'node',
					sequence: { groupOrder: 1 },
					include: ['src/**/*.{test,spec}.{js,ts}'],
					exclude: ['src/**/*.svelte.{test,spec}.{js,ts}']
				}
			}
		]
	}
});
