import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { withPolicy } from '../../scripts/csp.mjs';

const BOOT = 'boot("<\\/svg>")';
const START = '\n\tstart();\n';
const HEAD = '<head><meta charset="utf-8">';
const PAGE =
	'<!doctype html>\n<html lang="en">\n\t<head>\n\t\t<meta charset="utf-8" />' +
	'<!-- no <script> yet --><link rel="icon" href="/favicon.svg" /></head>' +
	`<body><script>${BOOT}</script><script src="/app.js"></script>` +
	`<div><SCRIPT>${START}</SCRIPT></div></body></html>`;

const TAG = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g;
const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const policy = (...scripts: string[]) =>
	`default-src 'none'; script-src 'self' 'wasm-unsafe-eval' ${scripts.map(sha256).join(' ')}; ` +
	`style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; ` +
	`connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; ` +
	`base-uri 'none'; form-action 'none'`;

function content(page: string): string {
	const tags = [...page.matchAll(TAG)];
	expect(tags).toHaveLength(1);
	return tags[0]![1]!;
}

describe('the script policy', () => {
	it('is this policy and no other, with a hash for each inline script', () => {
		expect(content(withPolicy(PAGE))).toBe(policy(BOOT, START));
	});

	it('is after the charset that opens the head, and nothing else moves', () => {
		const page = withPolicy(PAGE);
		expect(page).toContain('<head>\n\t\t<meta charset="utf-8" /><meta http-equiv=');
		expect(page.replace(TAG, '')).toBe(PAGE);
	});

	it('reads a quoted attribute to its end', () => {
		const page = withPolicy(`<html data-x="><head>"><HEAD class="a>b"><META CHARSET="UTF-8">`);
		expect(page).toMatch(/<META CHARSET="UTF-8"><meta http-equiv=[^>]*>$/);
	});

	it('replaces the tag it wrote before', () => {
		const once = withPolicy(PAGE);
		expect(withPolicy(once)).toBe(once);

		const more = withPolicy(once.replace('</body>', '<script>fonts()</script></body>'));
		expect(content(more)).toBe(policy(BOOT, START, 'fonts()'));
	});

	it.each([
		['no head', '<body></body>'],
		['no charset', '<head><script>a()</script></head>'],
		['a charset that is not utf-8', '<head><meta charset="iso-2022-jp" x="\x1b$B">\x1b(B">'],
		['one more attribute on its charset', '<head><meta charset="utf-8" charset="iso-2022-jp">'],
		['text before its head', `<!doctype html><html>.${HEAD}`],
		['a no-break space before its head', `<!doctype html>\xa0<html>${HEAD}`],
		['an element before its head', `<html><div hidden></div>${HEAD}`],
		['a script before its head', `<SCRIPT>early()</SCRIPT>${HEAD}`],
		['a comment before its head', `<!-- a --!><script>early()</script><!-- b -->${HEAD}`],
		['a head in its title', `<html><title>a <head> b</title>${HEAD}`]
	])('fails the build on a page with %s', (_, page) => {
		expect(() => withPolicy(page)).toThrow(/<head>/);
	});
});
