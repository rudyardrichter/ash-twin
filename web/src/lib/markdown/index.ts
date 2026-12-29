// This directory imports nothing from the app (markdown.spec.ts checks).

import wasmUrl from './build/markdown.wasm?url';
import { createLoader } from './loader';
import { NOTES, jsParser, wasmParser, type Build, type Options } from './parser';
import type { Tree } from './tree';

export { COMMONMARK, GFM, NOTES, type Build, type Options } from './parser';
export type { Align, Kind, Line, LinkForm, Node, Range, Task, Tree, WikiLinkRef } from './tree';

const loader = createLoader({
	hasWasm: () => typeof WebAssembly === 'object',
	async wasm() {
		const response = await fetch(wasmUrl);
		if (!response.ok) throw new Error(`${wasmUrl} answered ${response.status}`);
		return wasmParser(await response.arrayBuffer());
	},
	js: async () => jsParser(await import('./build/markdown.js')),
	timeoutMs: 10_000,
	retryMs: 10_000,
	now: () => performance.now(),
	log: (message) => console.warn(message)
});

/** Rejects when neither build loads; the next call starts another load. */
export const ready = (): Promise<Build> => loader.ready();

loader.start();

/** Null before `ready()` resolves, and for a text that made the module trap.
    Never throws. */
export const parse = (text: string, options: Options = NOTES): Tree | null =>
	loader.parse(text, options);

export const build = (): Build | null => loader.current()?.build ?? null;
