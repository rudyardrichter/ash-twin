/**
 * Lets the twins draw before the bundle loads.
 */
import { readFileSync } from 'node:fs';

import { minifySync } from 'vite';

const MARK = '<!--twins-boot-->';

/** @param {string} html */
export function withTwinsBoot(html) {
	if (!html.includes(MARK)) throw new Error(`index.html has no ${MARK} to put the twins' boot at`);
	const twins = readFileSync(new URL('../src/lib/twins.js', import.meta.url), 'utf8');
	const { code, errors } = minifySync(
		'twins-boot.js',
		`(() => {\n${twins.replaceAll(/^export /gm, '')}\nbootTwins();\n})();`
	);
	if (errors.length) throw new Error(`twins boot: ${errors.map((e) => e.message).join('; ')}`);
	// Keep this a classic script, not a module, so it runs before kit's boot
	// script below it and the app can never mount first.
	return html.replace(MARK, () => `<script>${code.replaceAll('</', '<\\/')}</script>`);
}
