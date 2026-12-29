/**
 * The PNGs are checked in; rerun after changing the mark in
 * scripts/favicon.mjs.
 *
 * apple-touch-icon.png is full-bleed and opaque; iOS rounds the corners itself
 * and fills transparency with black.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { twinsSvg } from './favicon.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'static');

// Android may crop a maskable icon to the inner circle of radius 0.4, and the
// mark's bounding square must fit inside it, so pad must be at least 0.217.
const ICONS = [
	{ file: 'icon-192.png', size: 192, svg: twinsSvg(), transparent: true },
	{ file: 'icon-512.png', size: 512, svg: twinsSvg(), transparent: true },
	{ file: 'icon-maskable-512.png', size: 512, svg: twinsSvg({ pad: 0.22, radius: 0 }) },
	{ file: 'apple-touch-icon.png', size: 180, svg: twinsSvg({ radius: 0 }) }
];

const browser = await chromium.launch();
const page = await browser.newPage();
for (const { file, size, svg, transparent } of ICONS) {
	await page.setViewportSize({ width: size, height: size });
	await page.setContent(
		`<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`
	);
	const png = await page.screenshot({ omitBackground: Boolean(transparent) });
	writeFileSync(join(OUT, file), png);
	console.log(`static/${file}  ${size}px  ${png.length} B`);
}
await browser.close();
