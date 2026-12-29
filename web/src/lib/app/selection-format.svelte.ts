import {
	isKind,
	isLink,
	kindRange,
	markRange,
	selectionFormats,
	type FormatCmd,
	type LinkCmd
} from '$lib/notes/format';
import { notes } from '$lib/notes/store.svelte';

import { formatChord, NO_FORMATS } from './format';
import { prefs } from './prefs.svelte';
import { editableSelection, exactOrLog, type EditableSelection } from './selection';
import { app, type FormatEditor, type NotePaneState } from './state.svelte';

/** A drag that ends at the pane's foot puts the bar under the pointer. A
    second click there within the double-click time must not press a button. */
const PRESS_DELAY_MS = 500;
const PRESS_SLOP_PX = 8;

interface Point {
	x: number;
	y: number;
}

/** One write and one undo step, and the text stays selected. False when
    nothing changes. */
export function formatSelection(sel: EditableSelection, cmd: FormatCmd): boolean {
	if (!exactOrLog(sel)) return false;
	if (isLink(cmd)) return linkInBlock(sel, cmd);
	const { body, from, to } = sel;
	const next = isKind(cmd) ? kindRange(body, from, to, cmd) : markRange(body, from, to, cmd);
	if (next) app.selectionAct(sel, { body: next.body, select: [next.a, next.b] });
	return next !== null;
}

function linkInBlock(sel: EditableSelection, cmd: LinkCmd): boolean {
	const { pane, body, from, to } = sel;
	const block = app.blockOf(sel);
	if (!block || notes.byId(pane.id)?.body !== body) return false;
	app.editBlock(pane, block.line, to, { anchor: from, then: cmd });
	return true;
}

export function chordOnSelection(e: KeyboardEvent, sel: EditableSelection): boolean {
	const cmd = formatChord(e);
	if (cmd) formatSelection(sel, cmd);
	return cmd !== null;
}

/** `up` is where the mouse button came up as the bar showed, and `pressed`
    where the latest press went down. */
function editorFor(pane: NotePaneState, up: Point | null, pressed: () => Point): FormatEditor {
	const shown = performance.now();
	const stray = () => {
		const p = pressed();
		const near = up !== null && Math.hypot(p.x - up.x, p.y - up.y) <= PRESS_SLOP_PX;
		return near && performance.now() - shown < PRESS_DELAY_MS;
	};
	return {
		formats: () => {
			const sel = editableSelection(pane);
			return sel ? selectionFormats(sel.body, sel.from, sel.to) : NO_FORMATS;
		},
		format: (cmd) => {
			const sel = !stray() && editableSelection(pane);
			return !!sel && formatSelection(sel, cmd);
		}
	};
}

interface BarSelection {
	pane: NotePaneState;
	editor: FormatEditor;
}

class SelectionBar {
	shown = $state.raw<BarSelection | null>(null);

	editorOf(pane: NotePaneState): FormatEditor | null {
		return this.shown?.pane === pane ? this.shown.editor : null;
	}
}

export const selectionBar = new SelectionBar();

export function watchSelection(): () => void {
	let down = false;
	let frame = 0;
	let up: Point | null = null;
	let pressed: Point = { x: NaN, y: NaN };
	const read = () => {
		frame = 0;
		const p = app.focused();
		const open = !down && prefs.formatBarOn && app.insert === null && p?.type === 'note';
		const pane = (open && editableSelection(p)?.pane) || null;
		if (pane !== (selectionBar.shown?.pane ?? null))
			selectionBar.shown = pane && { pane, editor: editorFor(pane, up, () => pressed) };
		up = null;
	};
	const queue = () => {
		if (!down) frame ||= requestAnimationFrame(read);
	};
	const press = (e: PointerEvent) => {
		down = true;
		pressed = { x: e.clientX, y: e.clientY };
		const onBar = e.target instanceof Element && e.target.closest('.format-bar') !== null;
		if (!onBar) selectionBar.shown = null;
	};
	const release = (e: PointerEvent) => {
		down = false;
		up = { x: e.clientX, y: e.clientY };
		queue();
	};
	window.addEventListener('pointerdown', press, true);
	window.addEventListener('pointerup', release, true);
	window.addEventListener('pointercancel', release, true);
	document.addEventListener('selectionchange', queue);
	return () => {
		cancelAnimationFrame(frame);
		selectionBar.shown = null;
		window.removeEventListener('pointerdown', press, true);
		window.removeEventListener('pointerup', release, true);
		window.removeEventListener('pointercancel', release, true);
		document.removeEventListener('selectionchange', queue);
	};
}
