// Lets Node run the app's TypeScript modules directly, with
// --experimental-strip-types.

import { existsSync } from 'node:fs';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const LIB = fileURLToPath(new URL('../src/lib/', import.meta.url));

// The hooks thread loads this module again.
if (isMainThread) register(import.meta.url);

export async function resolve(specifier, context, next) {
	let spec = specifier.startsWith('$lib/')
		? pathToFileURL(LIB + specifier.slice(5)).href
		: specifier;
	if ((spec.startsWith('.') || spec.startsWith('file:')) && !/\.[a-z]+$/.test(spec)) {
		const url = new URL(spec, context.parentURL);
		if (existsSync(`${fileURLToPath(url)}.ts`)) spec = `${url.href}.ts`;
	}
	return next(spec, context);
}
