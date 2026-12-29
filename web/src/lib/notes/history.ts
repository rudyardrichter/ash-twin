// A live note's undo history only keeps this page's edits.

import * as Y from 'yjs';

import type { Splice } from './diff';
import { diffSplice } from './splice';
import { TrackedSaveWrite } from './transport';

/** Origin of the app's body edits. editor-core adds YSyncConfig to the
    tracked origins, so an editor's typing is in the history too. */
export const EDIT = 'ashtwin-edit';

const PAUSE_MS = 500;

/** `end` is the end of the step's last change and `caret` the caret noted
    for the side the walk ends on, both as offsets into the text after it. */
export interface Walked {
	end: number;
	caret: number | null;
	/** On an undo, the far end of the selection that the step acted on, with
	    `caret` its near end. */
	selEnd: number | null;
	/** Folds that were closed before the step, which an undo closes
	    again; offsets from its first changed line. */
	closed: number[];
	/** Where an undo of the step puts the caret: a line offset from its first
	    changed line, or the text offset of the line a visit began on. */
	land: { line: number } | { at: number } | null;
	/** An undo of the step removed a paragraph started below the last block. */
	below: boolean;
	/** The step's splices, at offsets into the text before it. */
	edits: Splice[];
	text: string;
}

export type Anchor = Y.RelativePosition;

export class NoteHistory {
	readonly um: Y.UndoManager;
	readonly #text: Y.Text;
	#visit = -1;

	constructor(text: Y.Text) {
		this.#text = text;
		// a session's undo of its typing is this page's edit too
		this.um = new Y.UndoManager(text, {
			trackedOrigins: new Set<unknown>([EDIT, Y.UndoManager, TrackedSaveWrite]),
			captureTimeout: PAUSE_MS
		});
		// copy a step's meta onto the item its undo or redo pushes to the other stack
		this.um.on('stack-item-added', ({ stackItem }) => {
			const from = this.um.currStackItem;
			if (from && from !== stackItem) for (const [k, v] of from.meta) stackItem.meta.set(k, v);
		});
	}

	get canUndo(): boolean {
		return this.um.canUndo();
	}

	get canRedo(): boolean {
		return this.um.canRedo();
	}

	get depth(): number {
		return this.um.undoStack.length;
	}

	/** End the step being made. With `whole`, every change until the next
	    call is one step. */
	step(whole = false) {
		this.um.stopCapturing();
		this.um.captureTimeout = whole ? Infinity : PAUSE_MS;
		this.#visit = whole ? this.depth : -1;
	}

	get text(): string {
		return this.#text.toString();
	}

	anchor(at: number, assoc = 0): Anchor {
		return Y.createRelativePositionFromTypeIndex(this.#text, at, assoc);
	}

	place(a: Anchor): number | null {
		const doc = this.#text.doc;
		return doc ? (Y.createAbsolutePositionFromRelativePosition(a, doc)?.index ?? null) : null;
	}

	get made(): boolean {
		return this.#visit >= 0 && this.depth > this.#visit;
	}

	/** `closed` and a numeric `land` count lines from the step's first change. */
	mark(
		note: {
			before?: Anchor;
			/** The far end of a selection that starts at `before`. */
			selEnd?: Anchor;
			after?: number;
			closed?: number[];
			land?: number | Anchor;
			below?: true;
		},
		step = this.depth - 1
	) {
		const item = this.um.undoStack[step];
		if (!item) return;
		if (note.below) item.meta.set('below', true);
		if (note.before) item.meta.set('before', note.before);
		if (note.selEnd) item.meta.set('selEnd', note.selEnd);
		if (note.after !== undefined) item.meta.set('after', this.anchor(note.after));
		if (note.closed?.length) item.meta.set('closed', note.closed);
		if (note.land !== undefined) item.meta.set('land', note.land);
	}

	/** Keep the visit's changes in the text, with no step to undo them. */
	forget() {
		if (this.#visit < 0) return;
		this.um.undoStack.length = Math.min(this.um.undoStack.length, this.#visit);
		this.step();
	}

	/** Call when a socket starts, in the same task as `scrub`, which
	    garbage-collects the deleted text a step may refer to. */
	clear() {
		this.um.clear();
		if (this.#visit > 0) this.#visit = 0;
	}

	/** Undo the visit's steps so they can't be redone. */
	discard() {
		if (this.#visit < 0) return;
		this.um.stopCapturing();
		const older = this.um.undoStack.splice(0, this.#visit);
		const redos = this.um.redoStack.length;
		while (this.um.undoStack.length) this.#pop('undo');
		this.um.undoStack.unshift(...older);
		this.um.redoStack.length = redos;
	}

	/** One step at a time, since Yjs skips a step that changes nothing and
	    would undo a step that `#unmark` hasn't processed. */
	#pop(dir: 'undo' | 'redo') {
		const stack = dir === 'undo' ? this.um.undoStack : this.um.redoStack;
		let item = null;
		while (stack.length && !item) {
			const below = stack.splice(0, stack.length - 1);
			this.#unmark(stack[0]!);
			try {
				item = this.um[dir]();
			} finally {
				stack.unshift(...below);
			}
		}
		return item;
	}

	/** An editor's undo restores deleted text as a copy and sets `redone`
	    on the original, and Yjs doesn't restore an item whose `redone` is set.
	    So this clears `redone` on the step's deleted text, except where a peer
	    deleted the copy. */
	#unmark(step: Y.UndoManager['undoStack'][number]) {
		const doc = this.um.doc;
		/** Whether `ds` has `id`, and for how many of the `n` clocks from `id`
		    that result is the same. */
		const span = (ds: typeof step.deletions, id: Y.ID, n: number): [boolean, number] => {
			const edges = (ds.clients.get(id.client) ?? [])
				.flatMap((r) => [r.clock, r.clock + r.len])
				.filter((e) => e > id.clock);
			return [Y.isDeleted(ds, id), Math.min(n, ...edges.map((e) => e - id.clock))];
		};
		/** How much of the newest copy from `id` is one piece, and whether a
		    peer deleted that piece. */
		const fate = (id: Y.ID, len: number): [number, boolean] => {
			const c = Y.getItem(doc.store, id);
			const off = id.clock - c.id.clock;
			const n = Math.min(len, c.length - off);
			if (c instanceof Y.Item && c.redone)
				return fate(Y.createID(c.redone.client, c.redone.clock + off), n);
			// A deleted copy that this step made and didn't delete is a peer's
			// deletion. A copy from a step above was deleted when that step was undone.
			const [made, a] = span(step.insertions, id, n);
			const [cut, b] = span(step.deletions, id, n);
			return [Math.min(a, b), c.deleted && made && !cut];
		};
		doc.transact((tr) =>
			Y.iterateDeletedStructs(tr, step.deletions, (s) => {
				if (!(s instanceof Y.Item) || !s.redone) return;
				const [n, peer] = fate(s.redone, s.length);
				if (n < s.length) Y.getItemCleanStart(tr, Y.createID(s.id.client, s.id.clock + n));
				if (!peer) s.redone = null;
			})
		);
	}

	walk(dir: 'undo' | 'redo'): Walked | null {
		const was = this.#text.toString();
		const ops: Splice[] = [];
		const see = (e: Y.YTextEvent) => {
			let old = 0;
			for (const op of e.delta) {
				if (op.retain) {
					old += op.retain;
					continue;
				}
				const insert = typeof op.insert === 'string' ? op.insert : '';
				const del = op.delete ?? 0;
				const last = ops.at(-1);
				if (last && last.at + last.del === old) {
					last.del += del;
					last.insert += insert;
				} else ops.push({ at: old, del, insert });
				old += del;
			}
		};
		this.#text.observe(see);
		let item;
		try {
			do {
				ops.length = 0;
				item = this.#pop(dir);
			} while (item && this.#text.toString() === was);
		} finally {
			this.#text.unobserve(see);
		}
		if (!item) return null;
		// trim text that a splice deletes and inserts again unchanged
		const edits: Splice[] = [];
		let shift = 0;
		let end = 0;
		for (const s of ops) {
			const t = diffSplice(was.slice(s.at, s.at + s.del), s.insert);
			if (t.del || t.insert) {
				edits.push({ at: s.at + t.at, del: t.del, insert: t.insert });
				end = s.at + t.at + shift + t.insert.length;
			}
			shift += s.insert.length - s.del;
		}
		const rel: unknown = item.meta.get(dir === 'undo' ? 'before' : 'after');
		const closed: unknown = dir === 'undo' ? item.meta.get('closed') : undefined;
		const land: unknown = dir === 'undo' ? item.meta.get('land') : undefined;
		const selEnd: unknown = dir === 'undo' ? item.meta.get('selEnd') : undefined;
		const held = land instanceof Y.RelativePosition ? this.place(land) : null;
		return {
			end,
			caret: rel instanceof Y.RelativePosition ? this.place(rel) : null,
			selEnd: selEnd instanceof Y.RelativePosition ? this.place(selEnd) : null,
			closed: Array.isArray(closed) ? (closed as number[]) : [],
			land: typeof land === 'number' ? { line: land } : held === null ? null : { at: held },
			below: dir === 'undo' && item.meta.get('below') === true,
			edits,
			text: this.#text.toString()
		};
	}
}
