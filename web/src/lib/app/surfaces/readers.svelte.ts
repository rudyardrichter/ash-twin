import { isEscChord } from '$lib/dom';
import type { App, NotePaneState } from '../state.svelte';

/** The card that says who can read a note. */
export class ReadersCard {
	readonly name = 'readers card';
	constructor(
		private app: App,
		readonly pane: NotePaneState
	) {}

	close() {
		this.app.dismiss(this);
	}

	/** Consumes every key, so none edits the note under the card. Only
	    call preventDefault on the exit chord, or Tab, Enter and Space stop
	    working on the card's buttons. */
	onKey(e: KeyboardEvent): boolean {
		if (isEscChord(e)) {
			e.preventDefault();
			this.close();
		}
		return true;
	}
}
