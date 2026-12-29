import { createHash } from 'node:crypto';

const TAG = /<meta http-equiv="Content-Security-Policy"[^>]*>/g;
// HTML's whitespace. `\s` also matches characters that a browser reads as text.
const WS = '[\\t\\n\\f\\r ]';
const ATTRS = `(?:${WS}+[\\w:-]+(?:="[^"]*")?)*${WS}*\\/?`;
// A script before the head would run unchecked. With any other text there, the
// browser would put the tag outside the head. In a charset other than utf-8,
// the browser can decode the tag's bytes as other characters.
const START = new RegExp(
	`^${WS}*(?:<!doctype html>${WS}*)?(?:<html${ATTRS}>${WS}*)?<head${ATTRS}>` +
		`${WS}*<meta${WS}+charset="utf-8"${WS}*\\/?>`,
	'i'
);
const COMMENT_OR_SCRIPT =
	/<!--[\s\S]*?-->|<script\b[^>]*\ssrc\s*=[^>]*>|<script\b[^>]*>([\s\S]*?)<\/script>/gi;

/** @param {string} text */
const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/** @param {string[]} hashes */
const policy = (hashes) =>
	[
		`default-src 'none'`,
		`script-src ${[`'self'`, `'wasm-unsafe-eval'`, ...hashes].join(' ')}`,
		`style-src 'self' 'unsafe-inline'`,
		`img-src 'self' blob: data:`,
		`font-src 'self'`,
		`connect-src 'self'`,
		`worker-src 'self'`,
		`manifest-src 'self'`,
		`object-src 'none'`,
		`base-uri 'none'`,
		`form-action 'none'`
	].join('; ');

/**
 * Call it last; the policy blocks an inline script added to the page after it.
 *
 * @param {string} html
 */
export function withPolicy(html) {
	const page = html.replaceAll(TAG, '');
	const start = START.exec(page)?.[0];
	if (start === undefined)
		throw new Error(
			'index.html should start with its doctype, <html>, <head> and <meta charset="utf-8">'
		);
	const hashes = Array.from(page.matchAll(COMMENT_OR_SCRIPT), ([, text]) => text)
		.filter((text) => text !== undefined)
		.map(hash);
	const tag = `<meta http-equiv="Content-Security-Policy" content="${policy(hashes)}">`;
	return start + tag + page.slice(start.length);
}
