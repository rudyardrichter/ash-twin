// On a null result the caller should do nothing.
//
// A pane sets `data-stop="<index>"` on the element that draws the stop's
// text, not on a parent `<li>`, whose box includes its children.

function scroller(): HTMLElement | null {
	return document.querySelector('.pane.focused .body, .pane.focused .rows');
}

interface StopBox {
	stop: number;
	top: number;
	bottom: number;
}

function stopBoxes(): { boxes: StopBox[]; view: DOMRect; el: HTMLElement } | null {
	const s = scroller();
	if (!s) return null;
	const view = s.getBoundingClientRect();
	const boxes = [...s.querySelectorAll<HTMLElement>('[data-stop]')]
		.map((el) => {
			const r = el.getBoundingClientRect();
			return { stop: Number(el.dataset.stop), top: r.top, bottom: r.bottom };
		})
		.filter((b) => Number.isInteger(b.stop));
	// A query pane's field is in the pinned header, outside the scroller. A
	// zero-height box at the viewport's top lets `^U` reach it and `^D` start
	// from it.
	const pinned = document.querySelector<HTMLElement>('.pane.focused header[data-stop]');
	if (pinned) boxes.unshift({ stop: Number(pinned.dataset.stop), top: view.top, bottom: view.top });
	if (!boxes.length) return null;
	return { boxes, view, el: s };
}

export function visibleStops(): { first: number; last: number } | null {
	const m = stopBoxes();
	if (!m) return null;
	const { boxes, view } = m;
	// half-pixel slack: a stop flush against the viewport edge rounds either way
	const whole = boxes.filter((b) => b.top >= view.top - 0.5 && b.bottom <= view.bottom + 0.5);
	const seen = whole.length
		? whole
		: boxes.filter((b) => b.bottom > view.top && b.top < view.bottom);
	if (!seen.length) return null;
	return { first: seen[0]!.stop, last: seen[seen.length - 1]!.stop };
}

export function middleStop(): number | null {
	const vis = visibleStops();
	return vis && Math.floor((vis.first + vis.last) / 2);
}

/**
 * The caller must move the cursor before scrolling. Moving the cursor only
 * changes a class, so the boxes measured here stay valid across the move.
 */
export function halfPage(dir: 1 | -1, cur: number): { stop: number; scrollBy: number } | null {
	const m = stopBoxes();
	if (!m) return null;
	const { boxes, view, el } = m;
	const from = boxes.find((b) => b.stop === cur);
	if (!from) return null;
	// Outward from the cursor, so that `reduce` keeps the nearer stop on a tie
	// in both directions.
	const ahead =
		dir === 1 ? boxes.filter((b) => b.stop > cur) : boxes.filter((b) => b.stop < cur).reverse();
	if (!ahead.length) {
		// One stop can be a code block many screens tall. Vim then scrolls the
		// window and leaves the cursor on its stop.
		const room = dir === 1 ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
		if (room <= 1) return null;
		return { stop: cur, scrollBy: (dir * view.height) / 2 };
	}
	const goal = from.top + (dir * view.height) / 2;
	const to = ahead.reduce((best, b) =>
		Math.abs(b.top - goal) < Math.abs(best.top - goal) ? b : best
	);
	return { stop: to.stop, scrollBy: to.top - from.top };
}

export function scrollFocusedBy(px: number) {
	const s = scroller();
	if (s) s.scrollTop += px;
}
