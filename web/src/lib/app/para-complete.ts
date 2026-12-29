// The paragraph editor's wikilink popup, with the rows and keys of the
// CodeMirror one in complete.ts. The card is a non-editable child of the host,
// because the host is the only positioned box that scrolls with the body.

import { isEscChord, targetEl } from '$lib/dom';
import { ageSince } from '$lib/notes/age';

import {
	inCodeSpan,
	linkInsert,
	linkQuery,
	linkTargets,
	offersNew,
	rankTargets,
	type LinkSource,
	type LinkTarget
} from './link-complete';

const MAX_ROWS = 50;

interface Row {
	title: string;
	detail: string;
	ranges: [number, number][];
	fresh?: boolean;
}

export interface CompleteHost {
	/** The caret's source line split at the caret, or null with a selection. */
	around(): { before: string; after: string } | null;
	/** Replace `back` characters before the caret and `drop` after it. */
	replace(back: number, drop: number, insert: string): void;
	/** The painted line the caret is on, and the caret's client x. */
	anchor(): { line: HTMLElement; x: number } | null;
	links: LinkSource;
}

export interface LinkCompletion {
	readonly open: boolean;
	/** Re-read the text at the caret after the editor repaints. Refilters or
	    closes, and only opens when `typing`. */
	refresh(typing: boolean): void;
	/** Returns true if it handled `e`. */
	key(e: KeyboardEvent): boolean;
	close(): void;
	destroy(): void;
}

export function linkCompletion(el: HTMLElement, host: CompleteHost): LinkCompletion {
	const card = document.createElement('div');
	card.className = 'link-complete';
	card.contentEditable = 'false';
	card.setAttribute('role', 'listbox');
	let rows: Row[] = [];
	let selected = 0;
	let query: string | null = null;
	let targets: LinkTarget[] | null = null;
	/** Not `card.isConnected`; every repaint of the editor empties the host, and
	    the refresh after it puts the card back. */
	let up = false;

	// A press on the card would blur the host, which ends the session.
	const mousedown = (e: MouseEvent) => {
		e.preventDefault();
		const row = targetEl(e)?.closest('[role="option"]');
		if (!row) return;
		selected = Array.from(card.children).indexOf(row);
		accept();
	};
	card.addEventListener('mousedown', mousedown);
	const selectionchange = () => refresh(false);

	function render() {
		card.replaceChildren(
			...rows.map((r, i) => {
				const row = document.createElement('div');
				row.setAttribute('role', 'option');
				if (i === selected) row.setAttribute('aria-selected', 'true');
				const label = document.createElement('span');
				label.className = 'label';
				let at = 0;
				for (const [a, b] of r.ranges) {
					if (a > at) label.append(r.title.slice(at, a));
					const hit = document.createElement('b');
					hit.textContent = r.title.slice(a, b);
					label.append(hit);
					at = b;
				}
				if (at < r.title.length) label.append(r.title.slice(at));
				const detail = document.createElement('span');
				detail.className = 'detail';
				detail.textContent = r.detail;
				row.append(label, detail);
				return row;
			})
		);
		card.children[selected]?.scrollIntoView({ block: 'nearest' });
	}

	function place() {
		const a = host.anchor();
		if (!a) return;
		const hr = el.getBoundingClientRect();
		const lr = a.line.getBoundingClientRect();
		const left = Math.min(a.x - hr.left, hr.width - card.offsetWidth);
		card.style.left = `${Math.max(0, left)}px`;
		card.style.top = `${lr.bottom - hr.top}px`;
		const br = el.closest('.body')?.getBoundingClientRect();
		if (br && lr.bottom + card.offsetHeight > br.bottom && lr.top - card.offsetHeight >= br.top)
			card.style.top = `${lr.top - hr.top - card.offsetHeight}px`;
	}

	function hide() {
		if (up) document.removeEventListener('selectionchange', selectionchange);
		up = false;
		card.remove();
		query = null;
	}

	function close() {
		hide();
		targets = null;
	}

	function refresh(typing: boolean) {
		if (!typing && !up) return;
		const around = host.around();
		const q =
			around && !inCodeSpan(around.before, around.after)
				? linkQuery(around.before, around.after)?.query
				: undefined;
		if (q === undefined) return close();
		if (q !== query) selected = 0;
		if (q !== query || typing) {
			const now = Date.now();
			const age = ageSince(now);
			targets ??= linkTargets(host.links.notes(), host.links.self, now);
			const ranked = rankTargets(q, targets, MAX_ROWS);
			rows = ranked.map(({ target, ranges }) => ({
				title: target.title,
				detail: age(target.t),
				ranges
			}));
			if (offersNew(q, ranked)) rows.push({ title: q, detail: 'new', ranges: [], fresh: true });
		}
		query = q;
		if (!rows.length) return hide();
		selected = Math.min(selected, rows.length - 1);
		if (!up) document.addEventListener('selectionchange', selectionchange);
		up = true;
		if (!card.isConnected) el.append(card);
		render();
		place();
	}

	function accept() {
		const row = rows[selected];
		const around = host.around();
		const q = around && linkQuery(around.before, around.after);
		if (!row || !around || !q) return;
		const { back, drop, insert } = linkInsert(around.after, row.title, row.fresh);
		close();
		host.replace(q.typed.length + back, drop, insert);
	}

	function key(e: KeyboardEvent): boolean {
		if (!up) return false;
		// CapsLock reports `J` for an unshifted `j`.
		const k = e.key.toLowerCase();
		const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
		const next = (ctrl && (k === 'n' || k === 'j')) || e.key === 'ArrowDown';
		const prev = (ctrl && (k === 'p' || k === 'k')) || e.key === 'ArrowUp';
		if (next || prev) {
			selected = (selected + (next ? 1 : rows.length - 1)) % rows.length;
			render();
		} else if (e.key === 'Enter' || e.key === 'Tab') accept();
		else if (isEscChord(e)) close();
		else return false;
		e.preventDefault();
		return true;
	}

	return {
		get open() {
			return up;
		},
		refresh,
		key,
		close,
		destroy: () => {
			close();
			card.removeEventListener('mousedown', mousedown);
		}
	};
}
