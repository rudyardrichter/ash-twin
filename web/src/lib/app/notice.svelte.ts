// A module of its own, not a field on App. The mobile note page renders it,
// and importing App there would pull the desktop's panes, vim grammar and undo
// trees into its bundle.

const NOTICE_MS = 4000;

export interface NoticePart {
	text: string;
	title: boolean;
}

class Notice {
	/** An action that failed at the gesture, never a pending state. */
	text = $state<string | null>(null);
	parts = $state.raw<NoticePart[]>([]);
	#timer: ReturnType<typeof setTimeout> | undefined;

	/** `title` replaces `{title}` in `msg`. */
	flash(msg: string, title?: string) {
		this.clear();
		const at = title === undefined ? -1 : msg.indexOf('{title}');
		this.parts = (
			at < 0
				? [{ text: msg, title: false }]
				: [
						{ text: msg.slice(0, at), title: false },
						{ text: title!, title: true },
						{ text: msg.slice(at + '{title}'.length), title: false }
					]
		).filter((p) => p.text !== '');
		this.text = this.parts.map((p) => p.text).join('');
		this.#timer = setTimeout(() => this.clear(), NOTICE_MS);
	}

	/** The text can still be showing on whatever screen opens next, so that
	    surface must clear it to start blank. */
	clear() {
		clearTimeout(this.#timer);
		this.text = null;
		this.parts = [];
	}
}

export const notice = new Notice();
