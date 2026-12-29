// Only loaded once the doc's awareness has another client (together.svelte.ts),
// so a reader alone never fetches it.

import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import { blockSource, lineStarts } from './edit';
import { addInkSurface } from './ink';
import { caretEl, indexOf, onSelfKnown, peersOf, type Peer } from './presence';
import { fitsAround } from './splice';
import { renderedPoint } from './tap-prefix';

export interface ReaderView {
	/** Must be positioned, since the caret layer is absolutely placed in it. */
	host: HTMLElement;
	scroller: HTMLElement;
	body: string;
	blocks: { el: HTMLElement; line: number; lend: number }[];
	chrome: (n: HTMLElement) => boolean;
	/** The doc's text before and after the block that is open in an editor.
	    `blocks` leaves that block out, and `body` has the block's text from when
	    it opened. */
	open: {
		head: string;
		tail: string;
		range?: () => readonly [from: number, to: number, ...rest: unknown[]];
	} | null;
}

export interface ReaderPresenceOpts {
	text: Y.Text;
	awareness: Awareness;
	view: () => ReaderView | null;
	/** Everyone else here, on every draw. */
	onPeers: (peers: Peer[]) => void;
	/** Following stopped: the followed person left, or the reader took over. */
	onUnfollow: () => void;
	/** A click on another person's caret head or flag. */
	onPick: (peer: Peer) => void;
}

const VIEWPORT_MS = 250;

/** The one reader per doc whose view this client publishes: the one scrolled
    last. */
const publishers = new WeakMap<Awareness, object>();

interface Mapped {
	view: ReaderView;
	starts: number[];
	spans: [number, number][];
}

function mapOf(view: ReaderView): Mapped {
	const starts = lineStarts(view.body);
	const spans = view.blocks.map((b) => blockSource(view.body, b.line, b.lend, starts));
	return { view, starts, spans };
}

interface Around {
	m: Mapped;
	/** The body is the doc's text, with no open block that differs. */
	exact: boolean;
	/** Converts a position in the doc to one in the body. */
	at: (pos: number) => number | null;
}

function mappedAround(view: ReaderView | null, text: Y.Text): Around | null {
	if (!view) return null;
	const now = text.toString();
	if (view.body === now) return { m: mapOf(view), exact: true, at: (pos) => pos };
	if (!view.open) return null;
	const { head, tail, range } = view.open;
	if (!fitsAround(now, head, tail) || !fitsAround(view.body, head, tail)) return null;
	const after = now.length - tail.length;
	const shift = view.body.length - now.length;
	const [from, to] = range?.() ?? [head.length, after];
	return {
		m: mapOf(view),
		exact: false,
		at: (pos) => {
			if (pos >= from && pos <= to) return null;
			if (pos <= head.length) return pos;
			if (pos >= after) return pos + shift;
			// above a new block, `head` leaves out the spaces that end its last line
			return pos < from && !now.slice(head.length, pos).includes('\n') ? head.length : null;
		}
	};
}

/** The store trails the doc by one coalesce window after this device's
    edit. What is drawn stays up across it, or peers' carets blink out on
    every keystroke. */
function behind(view: ReaderView | null, text: Y.Text): boolean {
	return view !== null && !view.open && view.body !== text.toString();
}

function lastAtMost(n: number, value: (i: number) => number, x: number): number {
	let lo = 0;
	let hi = n - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (value(mid) <= x) lo = mid + 1;
		else hi = mid - 1;
	}
	return hi;
}

function blockAt(m: Mapped, pos: number): number | null {
	const i = lastAtMost(m.spans.length, (i) => m.spans[i]![0], pos);
	return i >= 0 && pos <= m.spans[i]![1] ? i : null;
}

function located(m: Mapped, pos: number): { node: Text; offset: number } | null {
	const i = blockAt(m, pos);
	if (i === null) return null;
	const b = m.view.blocks[i]!;
	const end = m.starts[b.lend + 1];
	const lines: [number, number] = [
		m.starts[b.line]!,
		end === undefined ? m.view.body.length : end - 1
	];
	return renderedPoint(b.el, m.view.body, lines, pos, m.view.chrome);
}

function caretBox(node: Text, offset: number): DOMRect | null {
	const r = document.createRange();
	const after = offset < node.length;
	r.setStart(node, after ? offset : Math.max(0, offset - 1));
	r.setEnd(node, after ? offset + 1 : offset);
	const box = r.getClientRects()[0];
	if (!box) return null;
	return after ? box : new DOMRect(box.right, box.top, 0, box.height);
}

export function readerPresence(opts: ReaderPresenceOpts) {
	const { text, awareness } = opts;
	const layer = document.createElement('div');
	layer.className = 'peer-layer';
	layer.setAttribute('aria-hidden', 'true');
	let frame = 0;
	let following: number | null = null;
	let followedTo: number | null = null;
	let scroller: HTMLElement | null = null;
	let lastSent = 0;
	let sendTimer: ReturnType<typeof setTimeout> | undefined;
	const token = {};
	let owed = false;
	let drawn = new Map<number, Peer>();
	let present: Peer[] = [];
	let unmatched = false;
	let beside = false;

	// The pane under the layer must not get the click, or it would move the
	// cursor or open the block to edit. Following starts on pointerup; a redraw
	// before the click replaces the caret, and the click then goes to the layer.
	let picked = false;
	const pick = (e: Event) => {
		const t = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-peer]') : null;
		const peer = t && drawn.get(Number(t.dataset.peer));
		if (e.type === 'click' && picked) {
			picked = false;
			e.stopPropagation();
			return;
		}
		if (!peer) return;
		e.stopPropagation();
		if (e.type !== 'pointerup' || (e as PointerEvent).button !== 0) return;
		picked = true;
		// a person on two devices is followed on the one that publishes a view
		const viewing = present.find((p) => p.name === peer.name && p.state.viewport != null);
		opts.onPick(viewing ?? peer);
	};
	for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click'])
		layer.addEventListener(type, pick);

	function draw() {
		frame = 0;
		const peers = (present = peersOf(awareness));
		opts.onPeers(peers);
		const view = opts.view();
		const around = mappedAround(view, text);
		const m = around?.exact ? around.m : null;
		const carets: HTMLElement[] = [];
		const next = new Map<number, Peer>();
		if (around) {
			const hr = around.m.view.host.getBoundingClientRect();
			for (const peer of peers) {
				const pos = indexOf(peer.state.cursor?.head, text);
				const drawn = pos === null ? null : around.at(pos);
				const at = drawn === null ? null : located(around.m, drawn);
				const box = at && caretBox(at.node, at.offset);
				if (!box) continue;
				const c = caretEl(peer);
				const host = around.m.view.host;
				// whole pixels, so the caret's head aligns to device pixels at 1x
				c.style.left = `${Math.round(box.left - hr.left - host.clientLeft + host.scrollLeft)}px`;
				c.style.top = `${Math.round(box.top - hr.top - host.clientTop + host.scrollTop)}px`;
				c.style.height = `${box.height}px`;
				if (!peer.own) {
					c.dataset.peer = String(peer.id);
					const hit = document.createElement('span');
					hit.className = 'peer-hit';
					c.prepend(hit);
					next.set(peer.id, peer);
				}
				carets.push(c);
			}
		}
		unmatched = behind(view, text);
		beside = peers.length > 0 && !!view?.open;
		if (!unmatched) {
			layer.replaceChildren(...carets);
			drawn = next;
			if (!carets.length) layer.remove();
			else if (view && layer.parentElement !== view.host) view.host.append(layer);
		}
		ink.repaint();
		watchScroll(view && peers.length ? view.scroller : null);
		if (m && owed) publishViewport();
		if (following !== null) followTo(peers.find((p) => p.id === following) ?? null, m);
	}

	const ink = addInkSurface({
		text,
		ranges(spans) {
			const view = opts.view();
			if (behind(view, text)) return null;
			const around = mappedAround(view, text);
			return spans.map(([from, to]) => {
				if (!around) return null;
				const [start, end] = [around.at(from), around.at(to)];
				const a = start === null ? null : located(around.m, start);
				const b = end === null ? null : located(around.m, end);
				if (!a || !b) return null;
				const r = document.createRange();
				r.setStart(a.node, a.offset);
				r.setEnd(b.node, b.offset);
				return r;
			});
		}
	});

	function schedule() {
		frame ||= requestAnimationFrame(draw);
	}

	function followTo(peer: Peer | null, m: Mapped | null) {
		if (!peer) {
			unfollow();
			return;
		}
		const pos = indexOf(peer.state.viewport, text);
		const i = pos === null || !m ? null : blockAt(m, pos);
		if (!m || i === null || pos === followedTo) return;
		followedTo = pos;
		const scroller = m.view.scroller;
		const top =
			m.view.blocks[i]!.el.getBoundingClientRect().top -
			scroller.getBoundingClientRect().top +
			scroller.scrollTop;
		const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
		scroller.scrollTo({ top, behavior: reduced ? 'instant' : 'smooth' });
	}

	function publishViewport() {
		clearTimeout(sendTimer);
		const around = mappedAround(opts.view(), text);
		const m = around?.exact ? around.m : null;
		// a view that can't be mapped now is published by the first draw that can
		owed = !m && publishers.get(awareness) === token;
		if (!m || publishers.get(awareness) !== token) return;
		const top = m.view.scroller.getBoundingClientRect().top;
		const i = m.view.blocks.findIndex((b) => b.el.getBoundingClientRect().bottom > top);
		if (i < 0) return;
		const [start] = m.spans[i]!;
		lastSent = Date.now();
		awareness.setLocalStateField('viewport', Y.createRelativePositionFromTypeIndex(text, start));
	}

	function scrolled() {
		publishers.set(awareness, token);
		clearTimeout(sendTimer);
		sendTimer = setTimeout(publishViewport, Math.max(0, lastSent + VIEWPORT_MS - Date.now()));
	}

	function watchScroll(el: HTMLElement | null) {
		if (el !== scroller) {
			scroller?.removeEventListener('scroll', scrolled);
			scroller = el;
			el?.addEventListener('scroll', scrolled, { passive: true });
		}
		if (el && !publishers.has(awareness)) {
			publishers.set(awareness, token);
			publishViewport();
		} else if (!el && publishers.get(awareness) === token) {
			publishers.delete(awareness);
			clearTimeout(sendTimer);
			if (awareness.getLocalState()?.viewport != null)
				awareness.setLocalStateField('viewport', null);
		}
	}

	/** A modifier alone doesn't end following, since it may start a shortcut. */
	function stop(e: Event) {
		const key = e instanceof KeyboardEvent ? e.key : '';
		if (!['Shift', 'Control', 'Alt', 'Meta'].includes(key)) unfollow();
	}

	function unfollow() {
		if (following === null) return;
		following = null;
		followedTo = null;
		window.removeEventListener('keydown', stop, true);
		window.removeEventListener('wheel', stop, true);
		window.removeEventListener('touchmove', stop, true);
		opts.onUnfollow();
	}

	const changed = ({ added, updated, removed }: Record<string, number[]>) => {
		if ([...added!, ...updated!, ...removed!].some((id) => id !== awareness.clientID)) schedule();
	};
	awareness.on('change', changed);
	// A doc opened from IndexedDB can trail a body rendered from the server's
	// copy, and the reader doesn't re-render when sync catches the doc up. Local
	// changes are skipped, or a keystroke in another pane would redraw each frame.
	const caughtUp = (_: Y.YTextEvent, tr: Y.Transaction) => {
		// An edit in an open block doesn't re-render the reader, but it can move the
		// blocks below.
		if (beside || (unmatched && !tr.local)) schedule();
	};
	text.observe(caughtUp);
	const known = onSelfKnown(schedule);
	const resize = new ResizeObserver(schedule);

	/** Redraw after the reader re-rendered. */
	function refresh() {
		schedule();
		const view = opts.view();
		resize.disconnect();
		if (view) resize.observe(view.host);
	}
	refresh();

	return {
		refresh,
		follow(id: number) {
			unfollow();
			following = id;
			window.addEventListener('keydown', stop, true);
			window.addEventListener('wheel', stop, { capture: true, passive: true });
			window.addEventListener('touchmove', stop, { capture: true, passive: true });
			schedule();
		},
		unfollow,
		destroy() {
			unfollow();
			cancelAnimationFrame(frame);
			ink.remove();
			awareness.off('change', changed);
			text.unobserve(caughtUp);
			known();
			resize.disconnect();
			watchScroll(null);
			layer.remove();
		}
	};
}

export type ReaderPresence = ReturnType<typeof readerPresence>;
