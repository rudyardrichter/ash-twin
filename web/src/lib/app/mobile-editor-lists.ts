import { syntaxTree } from '@codemirror/language';
import {
	Prec,
	RangeSetBuilder,
	type EditorState,
	type Extension,
	type Line,
	type Text
} from '@codemirror/state';
import {
	Decoration,
	EditorView,
	keymap,
	ViewPlugin,
	type DecorationSet,
	type ViewUpdate
} from '@codemirror/view';

import { syntaxEnd } from '$lib/notes/format';
import { isListLine, listDepth, parseBlocks, type ListItem } from '$lib/notes/md';

import { renumbering } from './editor-core';

function fenced(state: EditorState, at: number): boolean {
	let found = false;
	syntaxTree(state).iterate({
		from: at,
		to: at,
		enter: ({ name }) => {
			found ||= name === 'FencedCode';
		}
	});
	return found;
}

const BULLET = Decoration.mark({ class: 'cm-bullet' });

function bulletMarks(view: EditorView): DecorationSet {
	const { state } = view;
	const { head } = state.selection.main;
	const set = new RangeSetBuilder<Decoration>();
	for (const range of view.visibleRanges) {
		for (let at = range.from; at <= range.to;) {
			const line = state.doc.lineAt(at);
			// a task's marker ends with its box, and the reader draws no bullet for it
			const marker = /^\s*[-*+] $/.exec(line.text.slice(0, syntaxEnd(line.text)))?.[0];
			if (marker) {
				const mark = line.from + marker.length - 2;
				const editing = head === mark || head === mark + 1;
				if (!editing && !fenced(state, mark)) set.add(mark, mark + 1, BULLET);
			}
			at = line.to + 1;
		}
	}
	return set.finish();
}

const bullets = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = bulletMarks(view);
		}
		update(u: ViewUpdate) {
			const parsed = syntaxTree(u.startState) !== syntaxTree(u.state);
			if (u.docChanged || u.viewportChanged || u.selectionSet || parsed)
				this.decorations = bulletMarks(u.view);
		}
	},
	{ decorations: (plugin) => plugin.decorations }
);

const THEME = EditorView.theme({
	// Not `color`; the syntax highlighting sets that on a span inside this one.
	'.cm-bullet': { position: 'relative', '-webkit-text-fill-color': 'transparent' },
	'.cm-bullet::before': {
		content: 'var(--bullet)',
		position: 'absolute',
		left: '50%',
		transform: 'translateX(-50%)',
		'-webkit-text-fill-color': 'var(--muted)'
	}
});

const indentOf = (text: string) => text.length - text.trimStart().length;

/** The indent of the item that contains `line`, or 0. */
function parentIndent(doc: Text, line: Line): number {
	const own = indentOf(line.text);
	for (let n = line.number - 1; n > 0; n--) {
		const { text } = doc.line(n);
		if (!isListLine(text)) return 0;
		if (indentOf(text) < own) return indentOf(text);
	}
	return 0;
}

const hasLine = (items: ListItem[], line: number): boolean =>
	items.some((it) => it.line === line || hasLine(it.children, line));

function deleteMarker(view: EditorView): boolean {
	const { doc, selection } = view.state;
	const { empty, head } = selection.main;
	const line = doc.lineAt(head);
	const end = syntaxEnd(line.text);
	// `- [x]` with no space after it is a box still being typed
	const after = empty && head === line.from + end && line.text[end - 1] === ' ';
	if (!after || !isListLine(line.text)) return false;
	// a list line can be code, or wrapped prose that starts with `1984.`
	const blocks = parseBlocks(doc.toString());
	if (!blocks.some((b) => b.kind === 'list' && hasLine(b.items, line.number - 1))) return false;
	const nested = (listDepth(line.text) ?? 0) > 0;
	const from = line.from + (nested ? parentIndent(doc, line) : 0);
	view.dispatch({
		changes: { from, to: nested ? line.from + indentOf(line.text) : head },
		scrollIntoView: true,
		userEvent: nested ? 'delete.dedent' : 'delete'
	});
	return true;
}

/** Must come before `markdownBase`, whose Backspace turns a list marker into
    spaces. */
export const listItems: Extension = [
	bullets,
	THEME,
	renumbering,
	Prec.high(keymap.of([{ key: 'Backspace', run: deleteMarker }]))
];
