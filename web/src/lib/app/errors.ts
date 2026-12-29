// Handle a rejection with one of these, not a bare `.catch(() => {})`; that's
// how an edit disappears with nothing on screen to say so.

import { recordError } from '$lib/report/errors';

import { notice } from './notice.svelte';

/** A rejection that can be dropped: a cache write, a clipboard write, a warm-up
    the next caller retries. `reason` says what is given up. */
export function dropRejection(reason: string): () => void {
	// `reason` is only read to keep the parameter live under noUnusedParameters.
	return () => void reason;
}

export function surfaceError(msg: string): (err: unknown) => void {
	return (err: unknown) => {
		notice.flash(msg);
		recordError(msg, err);
	};
}

export function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
