// Text another client types is painted with the CSS Custom Highlight API, so
// the DOM doesn't change and a re-render can't restart the fade.

import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { peersOf } from './presence';

export const DRY_MS = 1800;
const STEP_MS = 100;
const HOLD = 0.35;
const PREFIX = 'ash-ink-';

interface Fresh {
	from: Y.RelativePosition;
	to: Y.RelativePosition;
	color: string;
	at: number;
}

export interface InkSurface {
	text: Y.Text;
	/** Null while the surface's DOM is behind the doc; the last paint then
	    stays until it catches up. */
	ranges(spans: [number, number][]): (Range | null)[] | null;
}

interface Mark {
	range: Range;
	color: string;
	at: number;
}

const fresh = new WeakMap<Y.Text, Fresh[]>();
const surfaces = new Set<InkSurface>();
const held = new WeakMap<InkSurface, Mark[]>();
let painted: string[] = [];
let sheet: CSSStyleSheet | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let frame = 0;

const supported = () => typeof Highlight === 'function' && 'highlights' in CSS;

/** `live` returns false while a sync is catching this replica up; that
    text isn't fresh. */
export function watchInk(text: Y.Text, awareness: Awareness, live: () => boolean): void {
	text.observe((event, txn) => {
		const remote = !txn.local && awareness.getStates().size > 1 && live();
		if (!remote || !supported() || ![...surfaces].some((s) => s.text === text)) return;
		const colors = new Map(peersOf(awareness).map((p) => [p.id, p.color]));
		const list = fresh.get(text) ?? [];
		const at = performance.now();
		let index = 0;
		for (const op of event.delta) {
			if (typeof op.insert === 'string') {
				const from = Y.createRelativePositionFromTypeIndex(text, index);
				const color = from.item && colors.get(from.item.client);
				const to = Y.createRelativePositionFromTypeIndex(text, index + op.insert.length, -1);
				if (color) list.push({ from, to, color, at });
			}
			index +=
				typeof op.insert === 'string' ? op.insert.length : (op.retain ?? (op.insert ? 1 : 0));
		}
		fresh.set(text, list);
		if (list.length) schedule();
	});
}

export function addInkSurface(s: InkSurface): { repaint(): void; remove(): void } {
	surfaces.add(s);
	return {
		repaint() {
			if (fresh.get(s.text)?.length) schedule();
		},
		remove() {
			surfaces.delete(s);
			schedule();
		}
	};
}

function schedule() {
	frame ||= requestAnimationFrame(paint);
}

function span(text: Y.Text, f: Fresh): [number, number] | null {
	const from = Y.createAbsolutePositionFromRelativePosition(f.from, text.doc!);
	const to = Y.createAbsolutePositionFromRelativePosition(f.to, text.doc!);
	return from?.type === text && to?.type === text && from.index < to.index
		? [from.index, to.index]
		: null;
}

export function strength(age: number, reduced: boolean): number {
	if (reduced) return 100;
	const t = (age - HOLD * DRY_MS) / ((1 - HOLD) * DRY_MS);
	return Math.round(100 * (1 - Math.min(1, Math.max(0, t))));
}

function live(color: string): string {
	const probe = document.createElement('span');
	probe.className = 'peer-caret';
	probe.style.setProperty('--peer', color);
	probe.style.color = 'var(--peer-live)';
	document.body.append(probe);
	const resolved = getComputedStyle(probe).color;
	probe.remove();
	return resolved;
}

function paint() {
	frame = 0;
	clearTimeout(timer);
	const now = performance.now();
	const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
	const groups = new Map<string, { color: string; level: number; base: string; ranges: Range[] }>();
	const bases: string[] = [];
	for (const s of surfaces) {
		const list = (fresh.get(s.text) ?? []).filter((f) => now - f.at < DRY_MS);
		fresh.set(s.text, list);
		const spans = list.map((f) => span(s.text, f));
		const ranges = s.ranges(spans.filter((x) => x !== null));
		let marks: Mark[] = [];
		if (ranges) {
			let r = 0;
			list.forEach((f, i) => {
				const range = spans[i] ? ranges[r++] : null;
				if (range) marks.push({ range, color: f.color, at: f.at });
			});
			held.set(s, marks);
		} else marks = (held.get(s) ?? []).filter((m) => now - m.at < DRY_MS);
		for (const { range, color, at } of marks) {
			const level = strength(now - at, reduced);
			// The ink dries to its element's color, such as a link's.
			const el = range.startContainer;
			const base = getComputedStyle(el instanceof Element ? el : el.parentElement!).color;
			if (!bases.includes(base)) bases.push(base);
			const name = `${PREFIX}${color.slice(1)}-${level}-${bases.indexOf(base)}`;
			const group = groups.get(name) ?? { color, level, base, ranges: [] };
			group.ranges.push(range);
			groups.set(name, group);
		}
	}
	for (const name of painted) if (!groups.has(name)) CSS.highlights.delete(name);
	painted = [...groups.keys()];
	const lives = new Map<string, string>();
	let rules = '';
	for (const [name, g] of groups) {
		CSS.highlights.set(name, new Highlight(...g.ranges));
		if (!lives.has(g.color)) lives.set(g.color, live(g.color));
		rules += `::highlight(${name}){color:color-mix(in oklab,${lives.get(g.color)} ${g.level}%,${g.base})}`;
	}
	if (groups.size || sheet) {
		sheet ??= new CSSStyleSheet();
		if (!document.adoptedStyleSheets.includes(sheet))
			document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
		sheet.replaceSync(rules);
	}
	if (groups.size) timer = setTimeout(schedule, STEP_MS);
}
