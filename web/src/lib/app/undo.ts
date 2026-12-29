// Modeled on nvim's undo.c. Pure (no runes, DOM or store); state.svelte.ts
// does the wiring.

export interface UndoEntry {
	top: number;
	oldLines: string[];
	newLines: string[];
	/** Fold lines that were closed before this edit; undo closes them again. */
	closed?: number[];
}

/** One change (nvim u_header). */
export interface UndoNode {
	seq: number;
	time: number;
	entries: UndoEntry[];
	parent: UndoNode | null;
	children: UndoNode[];
	curChild: number;
	/** Source lines, not stop indices, so the cursor restore stays correct
	    after fold changes. */
	cursorBefore: number;
	cursorAfter: number;
	colBefore?: number;
	colAfter?: number;
	/** The far end of the selection that the change acted on, as a line and
	    column, with cursorBefore and colBefore its near end. */
	selEnd?: [number, number];
	/** A session below the last block made it. */
	below?: boolean;
}

/** The end of what an undo of `e` put back, or a redo wrote, as a line and
    column in the body it leaves. */
export function changeEnd(e: UndoEntry, dir: 'undo' | 'redo'): [number, number] {
	const was = (dir === 'undo' ? e.newLines : e.oldLines).join('\n');
	const now = (dir === 'undo' ? e.oldLines : e.newLines).join('\n');
	let pre = 0;
	while (pre < was.length && pre < now.length && was[pre] === now[pre]) pre++;
	let suf = 0;
	while (
		suf < Math.min(was.length, now.length) - pre &&
		was[was.length - 1 - suf] === now[now.length - 1 - suf]
	)
		suf++;
	let end = now.length - suf;
	// a whole block's lines end on the blank line under it
	while (end > pre && now[end - 1] === '\n') end--;
	const head = now.slice(0, end);
	const nl = head.lastIndexOf('\n');
	return [e.top + head.split('\n').length - 1, head.length - nl - 1];
}

export function applyForward(body: string, e: UndoEntry): string {
	const lines = body.split('\n');
	lines.splice(e.top, e.oldLines.length, ...e.newLines);
	return lines.join('\n');
}

export function applyBack(body: string, e: UndoEntry): string {
	const lines = body.split('\n');
	lines.splice(e.top, e.newLines.length, ...e.oldLines);
	return lines.join('\n');
}

export function diffBodies(oldBody: string, newBody: string): UndoEntry | null {
	if (oldBody === newBody) return null;
	const a = oldBody.split('\n');
	const b = newBody.split('\n');
	const max = Math.min(a.length, b.length);
	let pre = 0;
	while (pre < max && a[pre] === b[pre]) pre++;
	let suf = 0;
	while (suf < max - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
	return {
		top: pre,
		oldLines: a.slice(pre, a.length - suf),
		newLines: b.slice(pre, b.length - suf)
	};
}

export function diffChanged(oldBody: string, newBody: string): UndoEntry {
	const e = diffBodies(oldBody, newBody);
	if (!e) throw new Error('diffChanged: the bodies are identical');
	return e;
}

export class UndoTree {
	readonly root: UndoNode = {
		seq: 0,
		time: 0,
		entries: [],
		parent: null,
		children: [],
		curChild: -1,
		cursorBefore: 0,
		cursorAfter: 0
	};
	/** The document is in the state after `cur`'s change. */
	cur: UndoNode = this.root;
	seqLast = 0;

	get seqCur(): number {
		return this.cur.seq;
	}

	/** The current node's other children stay as alternate branches. */
	commit(entries: UndoEntry[], cursorBefore: number, cursorAfter: number, time = Date.now()) {
		const node: UndoNode = {
			seq: ++this.seqLast,
			time,
			entries,
			parent: this.cur,
			children: [],
			curChild: -1,
			cursorBefore,
			cursorAfter
		};
		this.cur.children.push(node);
		this.cur.curChild = this.cur.children.length - 1;
		this.cur = node;
		return node;
	}

	/** Returns the node whose change the caller must revert (applyBack, last
	    entry first). */
	undo(): UndoNode | null {
		const parent = this.cur.parent;
		if (parent === null) return null;
		const node = this.cur;
		parent.curChild = parent.children.indexOf(node);
		this.cur = parent;
		return node;
	}

	/** Returns the node whose change the caller must replay (applyForward, in
	    entry order). */
	redo(): UndoNode | null {
		if (this.cur.curChild < 0) return null;
		const node = this.cur.children[this.cur.curChild]!;
		this.cur = node;
		return node;
	}
}
