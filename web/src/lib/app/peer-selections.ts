// Replaces y-codemirror.next's yRemoteSelections, whose caret has no flag that
// folds and doesn't distinguish this user's other device from another person.

import { Annotation, type EditorState, type Extension, type Range } from '@codemirror/state';
import {
	Decoration,
	type DecorationSet,
	type EditorView,
	ViewPlugin,
	type ViewUpdate,
	WidgetType
} from '@codemirror/view';
import * as Y from 'yjs';

import { addInkSurface } from '$lib/notes/ink';
import { caretEl, indexOf, onSelfKnown, peersOf, type Peer } from '$lib/notes/presence';

import type { CollabTarget } from './editor-core';

const peersMoved = Annotation.define<null>();

class CaretWidget extends WidgetType {
	constructor(readonly peer: Peer) {
		super();
	}

	override eq(other: CaretWidget): boolean {
		const [a, b] = [this.peer, other.peer];
		return a.id === b.id && a.color === b.color && a.name === b.name && a.own === b.own;
	}

	toDOM(): HTMLElement {
		return caretEl(this.peer);
	}

	override ignoreEvent(): boolean {
		return true;
	}
}

export type Outside = (state: EditorState, pos: number) => boolean;

function decorate(
	view: EditorView,
	{ text, awareness }: CollabTarget,
	outside?: Outside
): DecorationSet {
	const len = view.state.doc.length;
	const marks: Range<Decoration>[] = [];
	for (const peer of peersOf(awareness)) {
		const head = indexOf(peer.state.cursor?.head, text);
		const anchor = indexOf(peer.state.cursor?.anchor, text) ?? head;
		if (head === null || anchor === null || head > len || anchor > len) continue;
		if (outside?.(view.state, head)) continue;
		const [from, to] = anchor < head ? [anchor, head] : [head, anchor];
		if (from < to)
			marks.push(
				Decoration.mark({
					attributes: { style: `background: color-mix(in srgb, ${peer.color} 22%, transparent)` }
				}).range(from, to)
			);
		marks.push(
			Decoration.widget({ widget: new CaretWidget(peer), side: head > anchor ? -1 : 1 }).range(head)
		);
	}
	return Decoration.set(marks, true);
}

/** Only the viewport has DOM. */
function domRange(view: EditorView, [from, to]: [number, number]): globalThis.Range | null {
	if (from < view.viewport.from || to > view.viewport.to) return null;
	const a = view.domAtPos(from);
	const b = view.domAtPos(to);
	const r = document.createRange();
	r.setStart(a.node, a.offset);
	r.setEnd(b.node, b.offset);
	return r;
}

export function peerSelections(collab: CollabTarget, outside?: Outside): Extension {
	const { text, awareness } = collab;
	return ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			off: () => void;
			ink: ReturnType<typeof addInkSurface>;

			constructor(view: EditorView) {
				this.decorations = decorate(view, collab, outside);
				const moved = ({ added, updated, removed }: Record<string, number[]>) => {
					const others = [...added!, ...updated!, ...removed!].some(
						(id) => id !== awareness.clientID
					);
					if (others) view.dispatch({ annotations: peersMoved.of(null) });
				};
				awareness.on('change', moved);
				const known = onSelfKnown(() => view.dispatch({ annotations: peersMoved.of(null) }));
				this.off = () => {
					awareness.off('change', moved);
					known();
				};
				this.ink = addInkSurface({ text, ranges: (spans) => spans.map((s) => domRange(view, s)) });
			}

			update(u: ViewUpdate) {
				this.publish(u);
				if (u.docChanged || u.transactions.some((t) => t.annotation(peersMoved) !== undefined))
					this.decorations = decorate(u.view, collab, outside);
				// any update can redraw lines, which detaches the ranges painted on them
				this.ink.repaint();
			}

			publish(u: ViewUpdate) {
				if (!u.view.hasFocus || !u.view.dom.ownerDocument.hasFocus()) return;
				const sel = u.state.selection.main;
				const cursor = (awareness.getLocalState() as Peer['state'] | null)?.cursor;
				const anchor = Y.createRelativePositionFromTypeIndex(text, sel.anchor);
				const head = Y.createRelativePositionFromTypeIndex(text, sel.head);
				const same = (rel: unknown, to: Y.RelativePosition) =>
					rel != null && Y.compareRelativePositions(Y.createRelativePositionFromJSON(rel), to);
				if (!same(cursor?.anchor, anchor) || !same(cursor?.head, head))
					awareness.setLocalStateField('cursor', { anchor, head });
			}

			destroy() {
				this.off();
				this.ink.remove();
				if ((awareness.getLocalState() as Peer['state'] | null)?.cursor != null)
					awareness.setLocalStateField('cursor', null);
			}
		},
		{ decorations: (v) => v.decorations }
	);
}
