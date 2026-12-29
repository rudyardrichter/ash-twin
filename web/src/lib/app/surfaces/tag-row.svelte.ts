import { flushSync } from 'svelte';
import { isUndoChord } from '$lib/dom';
import { saves } from '$lib/notes/saves';
import { notes } from '$lib/notes/store.svelte';
import { normalizeTag, tagsEqual } from '$lib/notes/tags';
import type { App, NotePaneState } from '../state.svelte';

/** Module-level, because it must outlive the row that wrote it. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- command data, never rendered
const history = new Map<string, { back: string[][]; fwd: string[][] }>();

/**
 * A tag row acts on the pane it opened on, wherever focus moves later.
 * `sel` ranges over the chips plus a ghost add-slot at their end.
 */
export class TagRow {
	readonly name = 'tag row';
	sel = $state(0);
	edit = $state<{ at: number; adding: boolean; tag?: string } | null>(null);
	/** The pane that renders the chip input sets this. */
	buffer: (() => string) | null = null;

	constructor(
		private app: App,
		readonly pane: NotePaneState,
		/** True when the pointer opened the row for one chip. */
		private once = false
	) {}

	#tags(): string[] | null {
		return notes.byId(this.pane.id)?.tags ?? null;
	}

	/** Focus moving away unmounts the input before its blur fires, so blur
	    alone would drop a half-typed tag. */
	close() {
		if (this.edit && this.buffer) this.commitInput(this.buffer());
		this.edit = null;
		this.app.dismiss(this);
	}

	move(d: number) {
		const tags = this.#tags();
		if (tags) this.sel = Math.max(0, Math.min(this.sel + d, tags.length));
	}

	removeAtCursor() {
		const tags = this.#tags();
		if (!tags || this.sel >= tags.length) return;
		const at = this.sel;
		this.#write(tags.filter((_, i) => i !== at));
		// `tags` is the list before the removal.
		this.sel = Math.max(0, Math.min(at, tags.length - 2));
	}

	openInput(kind: 'i' | 'a' | 'A') {
		const tags = this.#tags();
		if (!tags) return;
		const len = tags.length;
		const sel = Math.min(this.sel, len);
		if (kind === 'i' && sel < len) this.edit = { at: sel, adding: false, tag: tags[sel] };
		else if (kind === 'A' || sel >= len) this.edit = { at: len, adding: true };
		else this.edit = { at: sel + 1, adding: true };
		// mount and focus the chip input before the next key arrives
		flushSync();
	}

	enter() {
		const tags = this.#tags();
		if (!tags) return;
		if (this.sel >= tags.length) this.openInput('A');
		else this.app.openQuery(`tag:${tags[this.sel]}`);
	}

	/**
	 * Esc commits too. Text equal to a tag the note has is kept verbatim, so a
	 * tag outside the charset keeps its spelling through an edit that changes
	 * nothing.
	 */
	commitInput(text: string) {
		const t = this.edit;
		if (!t) return;
		this.edit = null;
		const note = notes.byId(this.pane.id);
		if (!note) return;
		const tags = note.tags;
		const tag = tags.includes(text) ? text : normalizeTag(text);
		let next = tags;
		if (t.adding) {
			if (tag && !tags.includes(tag)) {
				const at = Math.min(t.at, tags.length);
				next = [...tags.slice(0, at), tag, ...tags.slice(at)];
			}
		} else {
			// find the chip by value, since another pane or a remote peer can shift
			// the list under an open input
			const at = t.tag === undefined ? -1 : tags.indexOf(t.tag);
			if (at < 0) {
				if (tag && !tags.includes(tag)) next = [...tags, tag];
			} else if (!tag) next = tags.filter((_, i) => i !== at);
			else if (tag !== tags[at])
				next = tags.includes(tag)
					? tags.filter((_, i) => i !== at)
					: tags.map((x, i) => (i === at ? tag : x));
		}
		this.#write(next);
		const after = notes.byId(this.pane.id)?.tags ?? [];
		const idx = tag ? after.indexOf(tag) : -1;
		this.sel = idx >= 0 ? idx : Math.min(t.at, after.length);
		if (this.once) this.close();
	}

	undo() {
		this.#walkHistory('back');
	}

	redo() {
		this.#walkHistory('fwd');
	}

	#walkHistory(dir: 'back' | 'fwd') {
		const tags = this.#tags();
		if (!tags) return;
		const h = history.get(this.pane.id);
		const step = h?.[dir].pop();
		if (!h || !step) return;
		(dir === 'back' ? h.fwd : h.back).push(tags);
		this.#write(step, false);
		this.sel = Math.min(this.sel, step.length);
	}

	#write(tags: string[], record = true) {
		const before = notes.byId(this.pane.id)?.tags;
		if (!before || tagsEqual(before, tags)) return;
		if (record) {
			let h = history.get(this.pane.id);
			if (!h) history.set(this.pane.id, (h = { back: [], fwd: [] }));
			h.back.push(before);
			h.fwd = [];
		}
		saves.setTags(this.pane.id, tags);
	}

	/** Keys typed in the chip input never reach here. */
	onKey(e: KeyboardEvent): boolean {
		if (e.altKey || (e.metaKey && !isUndoChord(e))) return false;
		let claimed = true;
		if (isUndoChord(e)) {
			if (e.shiftKey) this.redo();
			else this.undo();
		} else if (e.ctrlKey) {
			if (e.key === 'r') this.redo();
			else claimed = false;
		} else if (e.key === 'h' || e.key === 'b' || e.key === 'ArrowLeft') this.move(-1);
		else if (e.key === 'l' || e.key === 'w' || e.key === 'ArrowRight') this.move(1);
		else if (e.key === 'x') this.removeAtCursor();
		else if (e.key === 'i' || e.key === 'c') this.openInput('i');
		else if (e.key === 'a') this.openInput('a');
		else if (e.key === 'A') this.openInput('A');
		else if (e.key === 'Enter') this.enter();
		else if (e.key === 'u') this.undo();
		else if (e.key === 'k' || e.key === 'ArrowUp') {
			// the row is the note's top, so k does nothing
		} else if (e.key === 'j' || e.key === 'ArrowDown') {
			this.close();
			this.app.cursorTo(0);
			// eslint-disable-next-line no-restricted-syntax -- Ctrl-C closes the row through the unbound-key fallthrough below, never through this arm
		} else if (e.key === 'Escape' || e.key === 't') this.close();
		else claimed = false;
		if (claimed) {
			e.preventDefault();
			return true;
		}
		// a named key with no binding (Dead, F5, PageDown) must not move the cursor
		// off the row
		if (e.key.length !== 1 || e.isComposing) return true;
		this.close();
		this.app.cursorTo(0);
		// M and ^D/^U measure the rendered stops, which closing the row moves, so
		// flush the DOM before the key falls through
		flushSync();
		return false;
	}
}
