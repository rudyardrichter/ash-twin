import { syntaxTree } from '@codemirror/language';
import { RangeSetBuilder, StateEffect, type EditorState, type Extension } from '@codemirror/state';
import {
	Decoration,
	type DecorationSet,
	type EditorView,
	ViewPlugin,
	type ViewUpdate
} from '@codemirror/view';
import { untrack } from 'svelte';

import { watchInks } from './ink-watch.svelte';

/** The owner's `#rrggbb` for a link title that reaches someone else's page,
    null for any other. */
export type Ink = (title: string) => string | null;

export interface Anchor {
	from: number;
	to: number;
	title: string;
}

/** A code span is matched whole, so a link inside one isn't an anchor. A target
    doesn't contain `[[`, as in md.ts's WIKI_RE. */
const SCAN = /`[^`\n]+`|\[\[((?:[^[\]\n]|\[(?!\[))+)\]\]/g;

/** The link titles in `text`, offsets shifted by `base`. A pipe opens an
    alias, and the title before it is trimmed, as the reader reads it. */
export function anchors(text: string, base = 0): Anchor[] {
	const out: Anchor[] = [];
	for (const m of text.matchAll(SCAN)) {
		const inner = m[1];
		if (inner === undefined) continue;
		const at = m.index + 2;
		const bar = inner.indexOf('|');
		if (bar === -1) {
			out.push({ from: base + at, to: base + at + inner.length, title: inner });
			continue;
		}
		const head = inner.slice(0, bar);
		const title = head.trim();
		if (!title) continue;
		const lead = head.length - head.trimStart().length;
		out.push({ from: base + at + lead, to: base + at + lead + title.length, title });
	}
	return out;
}

/** `drawn` records each title's answer, colored or not, for `watchInks`. */
export function inked(
	list: Anchor[],
	ink: Ink,
	drawn: Map<string, string | null>
): (Anchor & { color: string })[] {
	return untrack(() => {
		const out: (Anchor & { color: string })[] = [];
		for (const a of list) {
			let color = drawn.get(a.title);
			if (color === undefined) {
				color = ink(a.title);
				drawn.set(a.title, color);
			}
			if (color !== null) out.push({ ...a, color });
		}
		return out;
	});
}

const reink = StateEffect.define<null>();
const marks = new Map<string, Decoration>();

function markOf(color: string): Decoration {
	let m = marks.get(color);
	if (m === undefined) {
		m = Decoration.mark({
			class: 'author-ink anchor',
			attributes: { style: `--author: ${color}` }
		});
		marks.set(color, m);
	}
	return m;
}

/** Code the reader draws as code, where `[[x]]` is no link. */
const CODE = new Set(['InlineCode', 'FencedCode', 'CodeBlock']);

function inCode(state: EditorState, pos: number): boolean {
	let code = false;
	syntaxTree(state).iterate({
		from: pos,
		to: pos,
		enter: (n) => {
			if (CODE.has(n.name)) code = true;
			return !code;
		}
	});
	return code;
}

/** The mark must wrap the markdown highlighter's span, which underlines
    `[title]` in ink, so author.css can recolor that underline. Keep this
    plugin's precedence below the highlighter's: the lower-precedence mark is
    the outer one. */
export function authorLinks(ink: Ink): Extension {
	return ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			drawn = new Map<string, string | null>();
			stop: () => void;

			constructor(view: EditorView) {
				this.decorations = this.build(view);
				this.stop = watchInks(
					() => this.drawn,
					ink,
					() => view.dispatch({ effects: reink.of(null) })
				);
			}

			update(u: ViewUpdate) {
				const asked = u.transactions.some((t) => t.effects.some((e) => e.is(reink)));
				if (u.docChanged || u.viewportChanged || asked) this.decorations = this.build(u.view);
			}

			build(view: EditorView): DecorationSet {
				const b = new RangeSetBuilder<Decoration>();
				const doc = view.state.doc;
				this.drawn = new Map();
				let last = 0;
				for (const { from, to } of view.visibleRanges) {
					// whole lines, so an anchor across the range's edge is found
					const start = Math.max(last, doc.lineAt(from).from);
					const end = doc.lineAt(to).to;
					if (end <= start) continue;
					const found = anchors(doc.sliceString(start, end), start).filter(
						(a) => !inCode(view.state, a.from)
					);
					for (const a of inked(found, ink, this.drawn)) b.add(a.from, a.to, markOf(a.color));
					last = end;
				}
				return b.finish();
			}

			destroy() {
				this.stop();
			}
		},
		{ decorations: (p) => p.decorations }
	);
}
