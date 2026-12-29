import { isEscChord } from '$lib/dom';
import { copyNote, type CopyAs } from '$lib/notes/copy';
import { notes } from '$lib/notes/store.svelte';
import type { App } from '../state.svelte';

type ItemId = 'rename' | CopyAs | 'delete';

export interface MenuItem {
	id: ItemId;
	label: string;
}

/** Note menu (`m`, or a click on the header's title), on the focused note pane. */
export class NoteMenu {
	readonly name = 'note menu';
	armed = $state(false);
	#cur = $state(0);

	/** `rename` is false when the title field is already open. It's fixed at
	    open so the rows never shift under the pointer. */
	constructor(
		private app: App,
		private rename = true
	) {}

	/** Every cursor move must go through this setter. */
	get cur() {
		return this.#cur;
	}
	set cur(i: number) {
		if (i !== this.#cur) this.armed = false;
		this.#cur = i;
	}

	get items(): MenuItem[] {
		const copies: MenuItem[] = [
			{ id: 'link', label: 'copy link' },
			{ id: 'markdown', label: 'copy as markdown' },
			{ id: 'rich', label: 'copy as rich text' }
		];
		const p = this.app.focused();
		const note = p?.type === 'note' ? notes.byId(p.id) : undefined;
		if (note && !notes.owns(note)) return copies;
		return [
			...(this.rename ? [{ id: 'rename', label: 'rename' } as const] : []),
			...copies,
			{ id: 'delete', label: this.armed ? 'really delete?' : 'delete' }
		];
	}

	close() {
		this.app.dismiss(this);
	}

	move(d: number) {
		this.cur = Math.min(Math.max(this.cur + d, 0), this.items.length - 1);
	}

	activate(i = this.cur) {
		const p = this.app.focused();
		if (p?.type !== 'note') return;
		const note = notes.byId(p.id);
		if (!note) return;
		this.cur = i;
		const id = this.items[i]!.id;
		switch (id) {
			case 'rename':
				this.close();
				this.app.retitle(p, note);
				return;
			case 'link':
			case 'markdown':
			case 'rich':
				copyNote(note, id);
				break;
			case 'delete':
				if (!this.armed) {
					this.armed = true;
					return;
				}
				this.close();
				this.app.deleteNote(note.id);
				return;
		}
		this.close();
	}

	onKey(e: KeyboardEvent): boolean {
		if (e.key === 'j' || e.key === 'ArrowDown') this.move(1);
		else if (e.key === 'k' || e.key === 'ArrowUp') this.move(-1);
		else if (e.key === 'Enter' || e.key === 'l') this.activate();
		else if (isEscChord(e) || e.key === 'm') this.close();
		e.preventDefault();
		return true;
	}
}
