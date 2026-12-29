// Only a note that the server reads may request a line's name, which has the
// hash of the plain bytes. Any other note's image comes from the outbox or
// through a field of the note.

import { items, itemsNow } from './images-db';
import { work } from './work';

export interface RowOf {
	/** The store has a row of the note that isn't encrypted or refused. */
	plain: boolean;
	images: Record<string, string> | undefined;
}

/** `request`: request the line's name from the server. Null: no image yet. */
export type Drawn = Blob | 'request' | null;

/** What `draw` returns, when that doesn't require a read; null otherwise. */
export function drawNow(name: string, plain: boolean): 'request' | null {
	const all = itemsNow();
	return plain && all !== null && !all.has(name) ? 'request' : null;
}

const idle = (): Promise<void> =>
	new Promise((resolve) => {
		if (typeof requestIdleCallback === 'function')
			requestIdleCallback(() => resolve(), { timeout: 100 });
		else setTimeout(resolve, 0);
	});

export async function draw(note: string, name: string, row: RowOf): Promise<Drawn> {
	const item = (itemsNow() ?? (await items())).get(name);
	// The bytes that the pass would take for this note, with no request.
	const reached = item?.notes[note] ? await work('plain', name) : null;
	if (reached) return reached;
	const plainly = item?.old === true || Object.values(item?.notes ?? {}).some((a) => a.plain);
	const own = item?.bytes && row.plain && plainly ? await work('own', name) : null;
	if (own) return own;
	if (row.plain) return 'request';
	// Lets the note's open run first; the fetch and decrypt of its images run
	// in many short tasks that would otherwise interleave with it.
	await idle();
	return (await import('./through')).plainImage(note, name, row.images);
}
