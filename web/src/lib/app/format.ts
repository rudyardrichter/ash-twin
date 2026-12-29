import { hasMod, isMac } from '$lib/dom';
import type { FormatCmd, Formats } from '$lib/notes/format';

import type { FormatEditor } from './state.svelte';

export const NO_FORMATS: Formats = { marks: [], kind: null };

/** Every `editor.formats()` call parses the block. */
export function watchFormats(editor: FormatEditor, report: (f: Formats) => void): () => void {
	let frame = 0;
	let last = '';
	const read = () => {
		frame = 0;
		const f = editor.formats();
		const key = `${f.kind} ${f.marks.join()}`;
		if (key === last) return;
		last = key;
		report(f);
	};
	const queue = () => {
		frame ||= requestAnimationFrame(read);
	};
	read();
	document.addEventListener('selectionchange', queue);
	return () => {
		cancelAnimationFrame(frame);
		document.removeEventListener('selectionchange', queue);
	};
}

/** On a Mac only ⌘ chords format, since Ctrl-B and Ctrl-E move the caret there. */
function formatModifier(e: KeyboardEvent): boolean {
	// AltGr reports Ctrl and Alt on Windows, and types `@` or `#` with a digit.
	return hasMod(e) && !e.getModifierState('AltGraph');
}

/** Digits match by `code`, since ⌥ and ⇧ change the `key` a digit types. */
export function formatChord(e: KeyboardEvent): FormatCmd | null {
	if (!formatModifier(e)) return null;
	return BUTTONS.find((b) => b.cmd !== 'link' && b.chord && pressed(b.chord, e))?.cmd ?? null;
}

/** The editor should only prevent it when it makes or undoes a link. Any
    other press of the chord is the palette's. */
export function isLinkChord(e: KeyboardEvent): boolean {
	return formatModifier(e) && pressed(LINK_CHORD, e);
}

export interface Chord {
	key: string;
	shift?: boolean;
	alt?: boolean;
}

function pressed(c: Chord, e: KeyboardEvent): boolean {
	const key = /\d/.test(c.key) ? e.code === `Digit${c.key}` : e.key.toLowerCase() === c.key;
	return key && e.shiftKey === (c.shift ?? false) && e.altKey === (c.alt ?? false);
}

export function chordLabel({ key, shift, alt }: Chord): string {
	const mac = isMac();
	const parts = [mac ? '⌘' : 'Ctrl'];
	if (alt) parts.push(mac ? '⌥' : 'Alt');
	if (shift) parts.push(mac ? '⇧' : 'Shift');
	parts.push(key.toUpperCase());
	return parts.join(mac ? '' : '+');
}

export interface FormatButton {
	cmd: FormatCmd;
	label: string;
	chord?: Chord;
	hint?: string;
}

const LINK_CHORD: Chord = { key: 'k' };

export const MARK_BUTTONS: readonly FormatButton[] = [
	{ cmd: 'strong', label: 'Bold', chord: { key: 'b' } },
	{ cmd: 'em', label: 'Italic', chord: { key: 'i' } },
	{ cmd: 'del', label: 'Strikethrough', chord: { key: 'x', shift: true } },
	{ cmd: 'code', label: 'Code', chord: { key: 'e' } },
	{ cmd: 'extlink', label: 'Link to a web page', chord: { key: 'k', shift: true } },
	{ cmd: 'link', label: 'Link to a note', chord: LINK_CHORD, hint: 'or type [[' }
];

export const KIND_BUTTONS: readonly FormatButton[] = [
	{ cmd: 'p', label: 'Paragraph', chord: { key: '0', alt: true } },
	{ cmd: 'h1', label: 'Heading 1', chord: { key: '1', alt: true } },
	{ cmd: 'h2', label: 'Heading 2', chord: { key: '2', alt: true } },
	{ cmd: 'h3', label: 'Heading 3', chord: { key: '3', alt: true } },
	{ cmd: 'ul', label: 'Bulleted list', chord: { key: '8', shift: true } },
	{ cmd: 'ol', label: 'Numbered list', chord: { key: '7', shift: true } },
	{ cmd: 'todo', label: 'To-do', chord: { key: '9', shift: true } },
	{ cmd: 'quote', label: 'Quote' }
];

const BUTTONS = [...MARK_BUTTONS, ...KIND_BUTTONS];
