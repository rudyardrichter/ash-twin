import type { Build, Options, Parser } from './parser';
import type { Tree } from './tree';

export interface Sources {
	hasWasm(): boolean;
	wasm(): Promise<Parser>;
	js(): Promise<Parser>;
	/** A build that takes longer than this to load counts as failed. */
	timeoutMs: number;
	/** After a failed load, `parse` starts the next load no sooner than this. */
	retryMs: number;
	now(): number;
	log(message: string): void;
}

export interface Loader {
	start(): void;
	ready(): Promise<Build>;
	current(): Parser | null;
	parse(text: string, options: Options): Tree | null;
}

const TRAPPED_KEPT = 16;

export function createLoader(sources: Sources): Loader {
	let parser: Parser | null = null;
	/** Never rejects, so a load nobody awaits can't be an unhandled rejection. */
	let attempt: Promise<Parser | Error> | null = null;
	let failedAt: number | null = null;
	const trapped = new Set<string>();

	async function load(): Promise<Parser | Error> {
		const why: string[] = [];
		if (sources.hasWasm()) {
			try {
				return (parser = await within(sources.wasm(), sources.timeoutMs));
			} catch (e) {
				why.push(`WebAssembly failed: ${String(e)}`);
			}
		} else {
			why.push('WebAssembly is missing');
		}
		try {
			parser = await within(sources.js(), sources.timeoutMs);
			sources.log(`markdown: the JavaScript build runs (${why.join('; ')})`);
			return parser;
		} catch (e) {
			why.push(`the JavaScript build failed: ${String(e)}`);
			attempt = null;
			failedAt = sources.now();
			return new Error(`markdown: no parser loads (${why.join('; ')})`);
		}
	}

	function start() {
		if (attempt || (failedAt !== null && sources.now() - failedAt < sources.retryMs)) return;
		attempt = load();
	}

	return {
		start,
		async ready() {
			attempt ??= load();
			const result = await attempt;
			if (result instanceof Error) throw result;
			return result.build;
		},
		current: () => parser,
		parse(text, options) {
			const p = parser;
			if (p === null) {
				start();
				return null;
			}
			if (trapped.has(text)) return null;
			try {
				return p.parse(text, options);
			} catch (error) {
				// A trap can leave the module's allocator and its result lock held.
				sources.log(`markdown: the ${p.build} build trapped and reloads: ${String(error)}`);
				trapped.add(text);
				if (trapped.size > TRAPPED_KEPT) trapped.delete(trapped.values().next().value ?? '');
				parser = null;
				attempt = load();
				return null;
			}
		}
	};
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		);
	});
}
