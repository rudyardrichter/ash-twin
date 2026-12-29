// Style metrics are read from a hidden `.kp-probe` element that each view
// renders in its prose container, so they follow the view's scoped CSS.

import { browser } from '$app/environment';

import { dropRejection } from '$lib/app/errors';
import { prefs } from '$lib/app/prefs.svelte';
import { Breaker } from '$lib/kp/breaker';
import { makeHyphenator, type Hyphenator } from '$lib/kp/hyphen';
import { canvasMeasurer, type Measure } from '$lib/kp/measure';

import { layoutParagraph, type KpLine, type Leaf, type MeasureCtx } from './kp-layout';
import type { Inline } from './md';

interface KpMetrics {
	text: string;
	bold: string;
	italic: string;
	boldItalic: string;
	code: string;
	/** Horizontal padding, border and margin around a code span's text. */
	codePad: number;
	fnref: string;
	/** Net horizontal space the fnref button adds. On mobile a negative margin
	    cancels the padding of its tap target. */
	fnrefPad: number;
}

const font = (cs: CSSStyleDeclaration) =>
	`${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;

const hPad = (cs: CSSStyleDeclaration) =>
	parseFloat(cs.paddingLeft) +
	parseFloat(cs.paddingRight) +
	parseFloat(cs.borderLeftWidth) +
	parseFloat(cs.borderRightWidth) +
	parseFloat(cs.marginLeft) +
	parseFloat(cs.marginRight);

function readMetrics(probe: HTMLElement): KpMetrics | null {
	const span = probe.querySelector('span');
	const strong = probe.querySelector('strong');
	const em = probe.querySelector('em');
	const code = probe.querySelector('code');
	const btn = probe.querySelector('sup button');
	if (!span || !strong || !em || !code || !btn) return null;
	const text = getComputedStyle(span);
	const bold = getComputedStyle(strong);
	const italic = getComputedStyle(em);
	const codeCs = getComputedStyle(code);
	const btnCs = getComputedStyle(btn);
	return {
		text: font(text),
		bold: font(bold),
		italic: font(italic),
		boldItalic: `${italic.fontStyle} ${bold.fontWeight} ${text.fontSize} ${text.fontFamily}`,
		code: font(codeCs),
		codePad: hPad(codeCs),
		fnref: font(btnCs),
		fnrefPad: hPad(btnCs)
	};
}

/** Metrics per probe, read again when a type pref changes or a webfont
    loads. */
const metricsCache = new WeakMap<HTMLElement, { k: string; m: KpMetrics | null }>();

function metricsFor(probe: HTMLElement, k: string): KpMetrics | null {
	const hit = metricsCache.get(probe);
	if (hit?.k === k) return hit.m;
	const m = readMetrics(probe);
	metricsCache.set(probe, { k, m });
	return m;
}

class KpFonts {
	/** Bumped when a webfont loads, which changes widths but not computed
	    styles. */
	version = $state(0);
	private measurers = new Map<string, Measure>();

	constructor() {
		if (browser) {
			document.fonts?.addEventListener('loadingdone', () => {
				this.measurers.clear();
				this.version++;
			});
		}
	}

	measurer(font: string): Measure {
		let m = this.measurers.get(font);
		if (!m) {
			try {
				m = canvasMeasurer(font);
			} catch {
				// A computed font that canvas rejects as a shorthand gets approximate
				// widths, not a broken pane.
				m = canvasMeasurer(`${/([\d.]+)px/.exec(font)?.[1] ?? 16}px serif`);
			}
			this.measurers.set(font, m);
		}
		return m;
	}
}

export const kpFonts = new KpFonts();

/** A measurer for the face `el` sets its own text in. */
export function measurerOf(el: HTMLElement): Measure {
	return kpFonts.measurer(font(getComputedStyle(el)));
}

/**
 * The patterns load in their own chunk. Until it loads, paragraphs are set
 * unhyphenated, and `version` then invalidates them.
 */
class KpHyphen {
	version = $state(0);
	private fn: Hyphenator | null = null;
	private loading = false;

	/** Null until the patterns load. */
	get(): Hyphenator | null {
		if (!this.fn && !this.loading && browser) {
			this.loading = true;
			void import('$lib/kp/patterns-en')
				.then(({ EN_US }) => {
					this.fn = makeHyphenator(EN_US);
					this.version++;
				})
				// don't retry on every layout after a failed load
				.catch(dropRejection('hyphenation patterns; paragraphs stay unhyphenated'));
		}
		return this.fn;
	}
}

export const kpHyphen = new KpHyphen();

function fontFor(leaf: Leaf, mx: KpMetrics): string {
	if (leaf.token.kind === 'code') return mx.code;
	if (leaf.token.kind === 'fnref') return mx.fnref;
	const bold = leaf.path.includes('strong');
	const italic = leaf.path.includes('em');
	return bold && italic ? mx.boldItalic : bold ? mx.bold : italic ? mx.italic : mx.text;
}

function measureCtx(mx: KpMetrics): MeasureCtx {
	const sp = kpFonts.measurer(mx.text)(' ');
	return {
		// TeX's cmr10 ratios. Every style uses the body text's space for them,
		// because a line's slack is one word-spacing value.
		spaceStretch: sp / 2,
		spaceShrink: sp / 3,
		space: (leaf) => kpFonts.measurer(fontFor(leaf, mx))(' '),
		leaf: (leaf, s) => {
			const m = kpFonts.measurer(fontFor(leaf, mx));
			if (leaf.token.kind === 'code') return m(s) + mx.codePad;
			// the [ ] the button's ::before/::after draw around the label
			if (leaf.token.kind === 'fnref') return m(`[${s}]`) + mx.fnrefPad;
			return m(s);
		}
	};
}

// Solving is synchronous and non-reentrant, so every paragraph shares one
// breaker and its node arena.
const sharedBreaker = new Breaker();

/** parseBlocks memoizes, so the inline array's identity is stable while the
    note body is. Each entry has up to two layouts, since a pane is wider at
    either end of the stack, beside one gutter, than between two. */
const cache = new WeakMap<Inline[], { key: string; lines: KpLine[] | null }[]>();

/**
 * Lines for one paragraph at `width` px, styled per the view's probe element.
 * Null when the pref is off, the probe hasn't mounted, or layoutParagraph
 * returns null, and callers then render the paragraph the ordinary way. Reads
 * `prefs.justify`, `prefs.serif`, `prefs.noteSize` and both version counters,
 * so a `$derived` caller lays the paragraph out again when one changes.
 */
export function kpLayout(
	inline: Inline[],
	width: number,
	probe: HTMLElement | null
): KpLine[] | null {
	const justify = prefs.justify;
	if (!browser || justify === 'off' || width <= 0 || !probe) return null;
	const hyphenate = justify === 'kp-hyphen' ? kpHyphen.get() : null;
	const styleKey = `${kpFonts.version}|${prefs.serif}|${prefs.noteSize}`;
	const mx = metricsFor(probe, styleKey);
	if (!mx) return null;
	const key = `${styleKey}|${width}|${mx.text}|${justify}|${kpHyphen.version}`;
	const kept = cache.get(inline) ?? [];
	const hit = kept.find((k) => k.key === key);
	if (hit) return hit.lines;
	const lines = layoutParagraph(inline, width, measureCtx(mx), {
		breaker: sharedBreaker,
		safetyPx: 0.5,
		hyphenate
	});
	cache.set(inline, [{ key, lines }, ...kept.slice(0, 1)]);
	return lines;
}
