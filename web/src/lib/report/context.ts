// The context must not contain a note's text, a title, a tag or a query.

import { version } from '$app/environment';

import { PREF_DEFAULTS, prefs, type PrefKey } from '$lib/app/prefs.svelte';
import { build } from '$lib/markdown';
import { sync } from '$lib/notes/docs-chunk';
import { unsyncedIds } from '$lib/notes/unsynced';
import { notes } from '$lib/notes/store.svelte';

import { recentErrors } from './errors';
import type { ShellFacts } from './reporting.svelte';
import { editorState } from './spot';

const matches = (query: string) => matchMedia(query).matches;

export function context(shell: ShellFacts) {
	const names = Object.keys(PREF_DEFAULTS) as PrefKey[];
	return {
		at: new Date().toISOString(),
		app: {
			version,
			// not location.search, which can contain a query
			path: location.pathname,
			markdown: build() ?? 'not loaded',
			webAssembly: typeof WebAssembly === 'object',
			installed: matches('(display-mode: standalone)'),
			serviceWorker: Boolean(navigator.serviceWorker?.controller),
			online: navigator.onLine,
			serverAway: sync.offline,
			notes: {
				count: notes.all.length,
				encrypted: notes.all.filter((n) => n.encrypted === true).length,
				loaded: notes.loaded,
				fromCache: notes.cached,
				unsent: unsyncedIds().length
			}
		},
		shell,
		editor: editorState(),
		browser: {
			userAgent: navigator.userAgent,
			language: navigator.language,
			window: [innerWidth, innerHeight],
			pixelRatio: devicePixelRatio,
			zoom: visualViewport?.scale ?? 1,
			touch: matches('(pointer: coarse)'),
			dark: matches('(prefers-color-scheme: dark)'),
			reducedMotion: matches('(prefers-reduced-motion: reduce)')
		},
		settings: Object.fromEntries(names.map((name) => [name, prefs[name]])),
		errors: recentErrors()
	};
}

export type Context = ReturnType<typeof context>;
