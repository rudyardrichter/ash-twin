// The bytes are on disk in the outbox, with their note, before the line
// enters the doc, which replicates the line and keeps it forever. A paste
// encrypts nothing, and doesn't take a lock or wait on the server.

import { EditorView } from '@codemirror/view';

import { dropRejection } from '$lib/app/errors';
import { notice } from '$lib/app/notice.svelte';
import { enlist } from '$lib/notes/listed';

import { has } from './has';
import { pasted, unpasted, type Pasted } from './items';
import { MAX_BLOB_BYTES, imageLineText, mintBlobName, sniffImage } from './name';
import { drain } from './upload';

export interface PasteTarget {
	/** The note that the session edits. A capture mints its id here. */
	note(): string;
	/** Called in the task of each insert of an image line. A session whose
	    text isn't in the note's doc stores it now; a pass looks for the line
	    in the doc, and waits while a save is stored. */
	inserted?(): void;
}

export interface PasteSink {
	/** False once the session that took the paste has ended. */
	connected(): boolean;
	/** Whether the selection starts a line and ends one. */
	edges(): { atStart: boolean; atEnd: boolean };
	insert(text: string): void;
}

const isImage = (f: { type: string }) => f.type.startsWith('image/');

/** `drop` takes a drop that has an image. Every other drop is CodeMirror's,
    which reads a text file's text. */
export function pasteMedia(target: PasteTarget, { drop = false } = {}) {
	return EditorView.domEventHandlers({
		drop: (event, view) => {
			const files = droppedFiles(event);
			return drop && files.some(isImage) && dropFiles(files, viewSink(view), target);
		},
		paste: (event, view) => {
			const images = pastedImages(event.clipboardData);
			if (!images.length) return false;
			// clipboardData is empty once the handler returns, so read the text
			// now, though only a paste with no usable image needs it.
			const text = event.clipboardData?.getData('text/plain') ?? '';
			void insertImages(viewSink(view), images, text, target);
			return true;
		}
	});
}

function viewSink(view: EditorView): PasteSink {
	return {
		connected: () => view.dom.isConnected,
		edges: () => {
			const { from, to } = view.state.selection.main;
			return {
				atStart: from === view.state.doc.lineAt(from).from,
				atEnd: to === view.state.doc.lineAt(to).to
			};
		},
		insert: (insert) => {
			const { from, to } = view.state.selection.main;
			view.dispatch({
				changes: { from, to, insert },
				selection: { anchor: from + insert.length },
				scrollIntoView: true,
				userEvent: 'input.paste'
			});
		}
	};
}

/** Reads `items`, since Safari leaves `files` empty for a screenshot taken
    moments ago. `getAsFile` has to run before the handler returns. */
export function pastedImages(data: DataTransfer | null): File[] {
	if (!data) return [];
	return Array.from(data.items)
		.filter((item) => item.kind === 'file' && isImage(item))
		.map((item) => item.getAsFile())
		.filter((file) => file !== null);
}

/** Call it in the handler; a drop's DataTransfer is empty once the handler returns. */
export const droppedFiles = (event: DragEvent): File[] =>
	Array.from(event.dataTransfer?.files ?? []);

/** False with no file, which leaves the drop to its default. */
export function dropFiles(files: File[], sink: PasteSink, target: PasteTarget): boolean {
	const images = files.filter(isImage);
	if (images.length < files.length) notice.flash("can't add that file");
	if (images.length) void insertImages(sink, images, '', target);
	return files.length > 0;
}

/**
 * For a note that the device has as encrypted, the id goes into the list of
 * encrypted notes before the item is written, so a later plaintext row of the
 * note is checked. Null when one of the writes failed.
 */
async function store(
	name: string,
	bytes: Uint8Array<ArrayBuffer>,
	note: string
): Promise<Pasted | null> {
	const as = has(note);
	if (as === 'encrypted' && !enlist(note)) return null;
	return pasted(name, bytes, note, as === 'plain').catch(() => null);
}

export async function insertImages(
	sink: PasteSink,
	files: File[],
	text: string,
	target: PasteTarget
) {
	const note = target.note();
	let landed = 0;
	let wrote = false;
	for (const file of files) {
		// Nothing in this loop may reject; a failed item must not stop the
		// items after it.
		const bytes = await file.arrayBuffer().then(
			(buf) => new Uint8Array(buf),
			() => null
		);
		if (!bytes) {
			notice.flash("can't paste that image");
			continue;
		}
		// file.type is only for the message; sniffImage is the check.
		if (!sniffImage(bytes)) {
			notice.flash(`can't paste ${file.type}`);
			continue;
		}
		if (bytes.length > MAX_BLOB_BYTES) {
			notice.flash('image too large (max 10 MiB)');
			continue;
		}
		const name = await mintBlobName(bytes, window.devicePixelRatio).catch(() => null);
		if (!name) {
			notice.flash("can't paste that image");
			continue;
		}
		const paste = await store(name, bytes, note);
		if (!paste) {
			notice.flash("can't store image");
			continue;
		}
		wrote = true;
		// The session can end during any await above, and CodeMirror ignores
		// a dispatch to a destroyed view.
		if (!sink.connected()) {
			notice.flash('image not inserted (editor closed)');
			await unpasted(paste).catch(dropRejection('a pass takes the note out of the item'));
			break;
		}
		sink.insert(refText(sink, imageLineText({ alt: '', name })));
		target.inserted?.();
		landed++;
	}
	if (!landed && text && sink.connected()) sink.insert(text);
	if (wrote) void drain();
}

function refText(sink: PasteSink, ref: string): string {
	const { atStart, atEnd } = sink.edges();
	return (atStart ? '' : '\n') + ref + (atEnd ? '' : '\n');
}
