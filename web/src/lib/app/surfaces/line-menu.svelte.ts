import { isEscChord } from '$lib/dom';
import { promoteLine } from '$lib/notes/edit';
import { notes } from '$lib/notes/store.svelte';
import { shiftLines } from '../folds';
import type { App, NotePaneState } from '../state.svelte';
import { diffChanged } from '../undo';

type ItemId = 'selection' | 'done' | 'promote' | 'copy' | 'cut' | 'below' | 'above' | 'close';

export interface LineItem {
	id: ItemId;
	label: string;
	/** The reader-mode key that does the same thing. */
	key?: string;
}

/**
 * Each item moves the cursor and calls the same verb as its key, so undo, the
 * register and `.` work as they do for the keys.
 */
export class LineMenu {
	readonly name = 'line menu';
	cur = $state(0);
	readonly items: LineItem[];
	/** The source lines the first and last stop start at, in `#body`. */
	readonly lines: number[];
	#body: string;

	constructor(
		private app: App,
		readonly pane: NotePaneState,
		line: number,
		last: number,
		/** Viewport coordinates of the click. */
		readonly x: number,
		readonly y: number,
		/** Whether the click was on the document's selection. */
		selection = false
	) {
		this.lines = [line, last];
		this.#body = notes.byId(pane.id)?.body ?? '';
		const t = app.targetsOf(pane).find((t) => t.line === line);
		const promo = line === last && t ? promoteLine(this.#body, t.line, t.lend) : null;
		const items: LineItem[] = selection ? [{ id: 'selection', label: 'copy' }] : [];
		items.push({ id: 'done', label: 'toggle done', key: 'x' });
		if (promo && promo !== 'banned')
			items.push({ id: 'promote', label: 'make into note', key: ';n' });
		items.push(
			{ id: 'copy', label: 'copy lines', key: 'yy' },
			{ id: 'cut', label: 'cut lines', key: 'dd' }
		);
		if (app.register?.length)
			items.push(
				{ id: 'below', label: 'paste lines below', key: 'p' },
				{ id: 'above', label: 'paste lines above', key: 'P' }
			);
		items.push({ id: 'close', label: 'close pane and all right', key: 'D' });
		this.items = items;
	}

	close() {
		this.app.dismiss(this);
	}

	move(d: number) {
		this.cur = Math.min(Math.max(this.cur + d, 0), this.items.length - 1);
	}

	/** An edit while the menu is open moves the lines, and one that removes
	    them leaves nothing to act on. */
	#stops(): [number, number] | null {
		const body = notes.byId(this.pane.id)?.body;
		if (body === undefined || !this.app.panes.includes(this.pane)) return null;
		const lines =
			body === this.#body ? this.lines : shiftLines(this.lines, diffChanged(this.#body, body));
		const targets = this.app.targetsOf(this.pane);
		const from = targets.findIndex((t) => t.line === lines[0]);
		const to = targets.findIndex((t) => t.line === lines[1]);
		return lines.length === 2 && from >= 0 && to >= from ? [from, to] : null;
	}

	activate(i = this.cur) {
		const app = this.app;
		const id = this.items[i]?.id;
		if (id === 'selection') {
			// The async clipboard can't write the source type. The `copy` event's
			// handler on the body can, and the menu's mousedown keeps the selection.
			document.execCommand('copy');
			this.close();
			return;
		}
		const stops = this.#stops();
		this.close();
		if (!id || !stops) return;
		const [from, to] = stops;
		app.focusPane(this.pane);
		app.cursorTo(id === 'below' ? to : from);
		const count = to - from + 1;
		switch (id) {
			case 'done':
				return app.toggleDoneAtCursor(count);
			case 'promote':
				return app.promoteAtCursor();
			case 'copy':
			case 'cut': {
				const before = app.register;
				app.operate(id === 'copy' ? 'y' : 'd', 'line', count);
				if (app.register !== before) app.copyRegister();
				return;
			}
			case 'below':
			case 'above':
				return app.pasteLines(id === 'above');
			case 'close':
				return app.closePanesRight();
		}
	}

	onKey(e: KeyboardEvent): boolean {
		if (e.key === 'j' || e.key === 'ArrowDown') this.move(1);
		else if (e.key === 'k' || e.key === 'ArrowUp') this.move(-1);
		else if (e.key === 'Enter') this.activate();
		else if (isEscChord(e)) this.close();
		e.preventDefault();
		return true;
	}
}
