// The branches are in order of precedence, and the first that takes a key
// returns.

import { flushSync } from 'svelte';

import { session } from '$lib/auth/session.svelte';
import {
	isEscChord,
	isMac,
	isOverlayChord,
	isPaletteChord,
	isSettingsChord,
	isUndoChord,
	targetEl,
	undoDir
} from '$lib/dom';
import { activateLink, applyLinkHighlight, cycleLink, focusedLinks } from './links';
import { prefs } from './prefs.svelte';
import { editableSelection, selectNote, type EditableSelection } from './selection';
import { chordOnSelection } from './selection-format.svelte';
import { halfPage, middleStop, scrollFocusedBy } from './screen';
import { stepSetting } from './settings';
import { app } from './state.svelte';
import { HintMode } from './surfaces/hints.svelte';

// `.` can replay an operator over a window motion (`dM`); state calls back
// through this hook so it never imports ./screen.
app.middleStop = middleStop;

function closeOverlays() {
	app.overlay = null;
	app.clearHints();
	app.grammar.clear();
}

export function handleKeydown(e: KeyboardEvent) {
	// The notes are under the sign-in dialog, and a key that reached them could
	// edit them.
	if (session.required) return;
	// Each branch below that handles an overlay chord must commit the open editor
	// before it opens the overlay.
	const editing = app.mode !== 'reader';
	const passes = isOverlayChord(e) && !e.defaultPrevented && !(editing && prefs.vim === 'on');
	const typing = editing || targetEl(e)?.matches('input, textarea');
	if (typing && !passes) return;

	// hint mode takes every key, even the palette chord
	if (app.surface instanceof HintMode) {
		app.surface.onKey(e);
		return;
	}

	// before the surface, so the palette chord still works when closing the last
	// pane has put keyboard focus on the rail
	if (isPaletteChord(e)) {
		e.preventDefault();
		app.grammar.clear();
		app.commitEditor();
		app.overlay = 'palette';
		return;
	}

	if (app.surface?.onKey(e)) return;

	if (app.overlay === 'settings') {
		if (e.key === 'Tab') return;
		// Read where the account stops begin from app.settingsStops, not from
		// settingsRows(); a fresh settingsRows() can have a color row that the open
		// sheet doesn't have.
		const onStop = app.settingsSel >= app.settingsStops.from;
		const stop = app.settingsPageStops[app.settingsSel];
		const down = e.key === 'j' || e.key === 'ArrowDown';
		const up = e.key === 'k' || e.key === 'ArrowUp';
		const left = e.key === 'h' || e.key === 'ArrowLeft';
		const right = e.key === 'l' || e.key === 'ArrowRight';
		if (down || up) {
			app.settingsSelTo(app.settingsSel + (down ? 1 : -1));
			// A focused button of the account block would take the next Enter from
			// the row the cursor is now on.
			if (targetEl(e)?.matches('#settings .account button'))
				document.getElementById('settings')?.focus();
		} else if (isEscChord(e)) app.settingsBack();
		else if (e.key === ',') app.overlay = null;
		else if (onStop) {
			// The buttons are in a lazy component, so only the rendered row has them.
			// A held Enter's repeats would arm and confirm a two-press button.
			if (e.key === 'Enter' && !e.repeat)
				document.querySelector<HTMLElement>('#settings .row.sel button')?.click();
		} else if (e.key === 'Enter' && !e.repeat) {
			// A held Enter opens a page, and its repeats must not close the sheet from it.
			if (typeof stop === 'string') app.settingsTo(stop);
			else app.overlay = null;
		} else if (typeof stop === 'object' && (left || right)) stepSetting(stop, left ? -1 : 1);
		e.preventDefault();
		return;
	}

	// the help card takes every key while open, or d/u/p would edit the note behind it
	if (app.overlay === 'help') {
		if (e.key === '?' || isEscChord(e)) closeOverlays();
		e.preventDefault();
		return;
	}

	if (e.ctrlKey && e.key === 'c' && isEscChord(e)) {
		e.preventDefault();
		closeOverlays();
		return;
	}
	if (isSettingsChord(e)) {
		e.preventDefault();
		app.commitEditor();
		// the sheet doesn't take focus, so the field would still get what is typed
		if (typing && e.target instanceof HTMLElement) e.target.blur();
		app.openSettings();
		return;
	}
	// vim keeps its own Ctrl keys
	const walk = isUndoChord(e) || prefs.vim === 'off' ? undoDir(e) : null;
	if (walk) {
		e.preventDefault();
		app.grammar.clear();
		if (walk === 'redo') app.redoAtCursor();
		else app.undoAtCursor();
		return;
	}
	if (prefs.vim === 'off') {
		const fp = app.focused();
		const rest = app.overlay === null && app.surface === null && fp?.type === 'note';
		const control = targetEl(e)?.closest('a, button, [role="button"], [role="menuitem"]') != null;
		const mod = isMac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
		const sel = rest && !document.getSelection()?.isCollapsed ? editableSelection(fp) : null;
		if (sel && selectionKey(e, sel, mod)) e.preventDefault();
		else if (e.key === '?') {
			e.preventDefault();
			app.overlay = 'help';
		} else if (isEscChord(e)) closeOverlays();
		else if (rest && e.key === 'Enter' && !e.repeat && !control) {
			e.preventDefault();
			holdEnter();
			app.reopenBlock(fp);
		} else if (rest && mod && !e.altKey && e.key === 'a' && selectNote(fp)) e.preventDefault();
		return;
	}
	// Ctrl-d / Ctrl-u, before the modifier bailout.
	if (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'd' || e.key === 'u')) {
		e.preventDefault();
		app.grammar.clear();
		const cur = app.cursorStop();
		const to = cur === null ? null : halfPage(e.key === 'd' ? 1 : -1, cur);
		if (to) {
			app.cursorTo(to.stop);
			// safe before the repaint, since the cursor class doesn't move any boxes
			scrollFocusedBy(to.scrollBy);
		}
		return;
	}
	if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'r') {
		e.preventDefault();
		app.redoAtCursor(app.grammar.takeCount());
		return;
	}
	// Shift's keydown comes before the capital it types, and the grammar
	// would abort on it.
	if (e.metaKey || e.ctrlKey || e.altKey || e.key === 'Shift') return;

	const fp = app.focused();
	const inQuery = fp?.type === 'query';

	// In a query pane only `y` arms, and only on a hit (`yy` copies its title);
	// any other operator would take the next key for nothing.
	const r = app.grammar.feed(e.key, (op) => !inQuery || (op === 'y' && app.queryCur(fp) > 0));
	switch (r.type) {
		case 'pending':
			return;
		case 'aborted':
			e.preventDefault();
			return;
		case 'leader':
			e.preventDefault();
			if (r.key === 'n') app.promoteAtCursor();
			return;
		case 'middle':
			// Pass the operator the motion, not the stop it resolves to now; `.`
			// must re-measure the window it replays into.
			e.preventDefault();
			if (r.op) app.operate(r.op, 'M', null);
			else {
				const stop = middleStop();
				if (stop !== null) app.cursorTo(stop);
			}
			return;
		case 'operate':
			e.preventDefault();
			// a hit has no lines for a motion to span
			if (inQuery) {
				if (r.op === 'y' && r.motion === 'line') app.yankHitTitle(r.count ?? 1);
				return;
			}
			app.operate(r.op, r.motion, r.count);
			return;
		case 'motion':
			e.preventDefault();
			if (r.motion === 'k' && fp?.type === 'note' && app.cursorStop() === 0) {
				app.enterTagRow();
				return;
			}
			app.moveCursor(r.motion, r.count);
			return;
		case 'unclaimed':
			break;
	}
	const n = r.count;

	switch (e.key) {
		case 'h':
			app.setFocus(app.focus - 1);
			applyLinkHighlight();
			break;
		case 'l':
			if (inQuery && app.focus === app.panes.length - 1) app.queryOpen();
			else app.setFocus(app.focus + 1);
			applyLinkHighlight();
			break;
		case 'H':
			app.movePane(-(n ?? 1));
			break;
		case 'L':
			app.movePane(n ?? 1);
			break;
		case 'u':
			app.undoAtCursor(n ?? 1);
			break;
		case '.':
			// a count replaces the recorded one, as in vim
			app.repeatChange(n);
			break;
		case 'Enter':
			// a link the mouse clicked keeps DOM focus; without this the browser
			// activates it again, following twice
			e.preventDefault();
			if (inQuery) app.queryEnter(e.shiftKey);
			else if (app.linkIdx >= 0) {
				activateLink(focusedLinks()[app.linkIdx], e.shiftKey);
				app.linkIdx = -1;
				applyLinkHighlight();
			} else app.followAtCursor(e.shiftKey);
			break;
		case 'n':
			cycleLink(1);
			break;
		case 'N':
			cycleLink(-1);
			break;
		case 'p':
			app.pasteLines(false, n ?? 1);
			break;
		case 'P':
			app.pasteLines(true, n ?? 1);
			break;
		case 'f':
			app.showHints();
			break;
		// the cursor is on a block, not a column, so i is I and a is A
		case 'i':
		case 'I':
			e.preventDefault();
			app.enterInsert('i');
			break;
		case 'o':
			e.preventDefault();
			app.enterInsert('o');
			break;
		case 'O':
			e.preventDefault();
			app.enterInsert('O');
			break;
		case 'A':
		case 'a':
			e.preventDefault();
			app.enterInsert('A');
			break;
		case 'Tab':
			e.preventDefault();
			if (e.shiftKey) app.foldAllAtFocus();
			else app.foldAtCursor();
			break;
		case ' ':
			e.preventDefault();
			if (e.shiftKey) app.toggleTreeAtCursor();
			else app.foldAtCursor();
			break;
		case 'q':
			app.closePane();
			break;
		case 'x':
			app.toggleDoneAtCursor(n ?? 1);
			break;
		case 'm':
			app.toggleNoteMenu();
			break;
		case 't':
			app.enterTagRow();
			break;
		case '/':
			e.preventDefault();
			app.overlay = 'cmdline';
			break;
		case '`':
			app.focusRail();
			break;
		case ',':
			app.openSettings();
			break;
		case 'D':
			app.closePanesRight();
			break;
		case '?':
			// the card focuses its filter before this key types its character
			e.preventDefault();
			app.overlay = 'help';
			break;
		case 'Escape':
			closeOverlays();
			break;
	}
}

/** A paste from the browser's menu over a selection of drawn text. */
export function handlePaste(e: ClipboardEvent) {
	const fp = app.focused();
	const reader =
		prefs.vim === 'off' &&
		app.mode === 'reader' &&
		app.overlay === null &&
		app.surface === null &&
		fp?.type === 'note' &&
		!e.defaultPrevented &&
		!targetEl(e)?.closest('input, textarea, [contenteditable]');
	const sel = reader && !document.getSelection()?.isCollapsed ? editableSelection(fp) : null;
	if (!sel) return;
	e.preventDefault();
	app.pasteOver(sel);
	flushSync();
	const to = new ClipboardEvent('paste', { clipboardData: e.clipboardData, cancelable: true });
	document.activeElement?.dispatchEvent(to);
}

/** True when the caller must prevent the key's default. False after the paste
    chord too, so the browser's paste reaches the editor that pasteOver opens. */
function selectionKey(e: KeyboardEvent, sel: EditableSelection, mod: boolean): boolean {
	const typed =
		/^.$/u.test(e.key) &&
		e.key !== ' ' &&
		!e.metaKey &&
		(!e.ctrlKey || e.getModifierState('AltGraph'));
	const chord = mod && !e.altKey && !e.shiftKey ? e.key.toLowerCase() : null;
	if (e.isComposing || e.key === 'Dead' || e.key === 'Process') return true;
	if (e.key === 'Backspace' || e.key === 'Delete') app.removeSelection(sel, '');
	else if (typed) app.removeSelection(sel, e.key);
	else if (chord === 'x') {
		document.execCommand('copy');
		app.removeSelection(sel, '');
	} else if (e.shiftKey && e.key in ARROWS && (isMac() ? e.key.startsWith('Arrow') : !e.metaKey)) {
		document.getSelection()?.modify('extend', ...extent(e));
	} else if (chord === 'v') {
		app.pasteOver(sel);
		return false;
	} else if (!chordOnSelection(e, sel)) return false;
	return true;
}

type Unit = 'character' | 'line' | 'lineboundary' | 'documentboundary';

/** A key's direction, its unit, and its unit with Cmd on a Mac (off a Mac,
    Ctrl with Home or End). */
const ARROWS: Record<string, ['backward' | 'forward', Unit, Unit]> = {
	ArrowLeft: ['backward', 'character', 'lineboundary'],
	ArrowRight: ['forward', 'character', 'lineboundary'],
	ArrowUp: ['backward', 'line', 'documentboundary'],
	ArrowDown: ['forward', 'line', 'documentboundary'],
	Home: ['backward', 'lineboundary', 'documentboundary'],
	End: ['forward', 'lineboundary', 'documentboundary']
};

/** Ctrl with Left or Right off a Mac moves by a word, as Alt does on a Mac. */
function extent(e: KeyboardEvent): ['backward' | 'forward', string] {
	const mac = isMac();
	const [dir, by, far] = ARROWS[e.key]!;
	if (mac ? e.metaKey : e.ctrlKey && !e.key.startsWith('Arrow')) return [dir, far];
	return [dir, by === 'character' && (mac ? e.altKey : e.ctrlKey) ? 'word' : by];
}

/** The Enter that opened a block is still down, and its repeats would type
    line breaks into the new editor until the key is released. */
function holdEnter() {
	const hold = (k: KeyboardEvent) => {
		if (k.key !== 'Enter') return;
		if (k.type === 'keydown' && k.repeat) {
			k.preventDefault();
			k.stopImmediatePropagation();
			return;
		}
		window.removeEventListener('keydown', hold, true);
		window.removeEventListener('keyup', hold, true);
	};
	window.addEventListener('keydown', hold, true);
	window.addEventListener('keyup', hold, true);
}
