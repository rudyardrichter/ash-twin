import { isEscChord } from '$lib/dom';
import { activateLink, linksIn } from '../links';
import type { App } from '../state.svelte';

const HINT_LETTERS = 'asdfghjkl;qwertyuiop'.split('');

/** Stack.svelte sets `data-idx` on each pane. */
const stackIdx = (pane: HTMLElement) => Number(pane.dataset.idx ?? -1);

interface Anchored {
	a: HTMLAnchorElement;
	pane: HTMLElement;
	r: DOMRect;
}

export class HintMode {
	readonly name = 'link hints';
	readonly chips: { letter: string; x: number; y: number }[];
	#anchors: HTMLAnchorElement[];
	#panes: number[];

	constructor(private app: App) {
		const anchored = linksIn('.pane')
			.map((a) => {
				const found = a.closest('.pane');
				const pane = found instanceof HTMLElement ? found : null;
				// a wrapped link spans several client rects; anchor the chip to the first line
				const r = a.getClientRects()[0] ?? a.getBoundingClientRect();
				return { a, pane, r };
			})
			// panes clip with `overflow: hidden`, and a clipped link still has a rect
			.filter((x): x is Anchored => {
				const { pane, r } = x;
				if (!pane || pane.offsetWidth < 420 || r.width === 0) return false;
				const p = pane.getBoundingClientRect();
				return r.bottom > p.top && r.top < p.bottom && r.right > p.left && r.left < p.right;
			})
			// letter the chips left to right across the stack, not in DOM order
			.sort((x, y) => stackIdx(x.pane) - stackIdx(y.pane))
			.slice(0, HINT_LETTERS.length);
		this.#anchors = anchored.map(({ a }) => a);
		this.#panes = anchored.map(({ pane }) => stackIdx(pane));
		this.chips = anchored.map(({ r }, i) => ({
			letter: HINT_LETTERS[i]!,
			// the chip's CSS transform moves it left of this point
			x: r.left,
			y: r.top + r.height / 2
		}));
	}

	close() {
		this.app.dismiss(this);
	}

	/** A key that isn't a chip letter must not reach the key grammar. */
	onKey(e: KeyboardEvent): boolean {
		e.preventDefault();
		if (isEscChord(e) || e.key === 'Backspace') {
			this.close();
			return true;
		}
		if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
			// Shifted, `;` arrives as `:`, which `toLowerCase` doesn't undo.
			const letter = e.key === ':' ? ';' : e.key.toLowerCase();
			const ci = this.chips.findIndex((h) => h.letter === letter);
			if (ci >= 0) {
				const a = this.#anchors[ci];
				const pane = this.#panes[ci]!;
				this.close();
				// A follow acts on the focused pane. Without this, Shift on a chip right
				// of focus would close the link's pane.
				if (pane >= 0) this.app.setFocus(pane);
				activateLink(a, e.shiftKey);
			}
		}
		return true;
	}
}
