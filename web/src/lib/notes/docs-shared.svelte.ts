// The doc layer's state for the entry bundle. It must not import yjs or
// ./docs.svelte, which load lazily through ./docs-chunk.

import type { WriteKind } from './types';
import { storedSaves, type Save } from './unsynced';

/** `offline` is true when no open doc's transport is connected and at least
    one is disconnected. Show it as offline, never as at risk; the doc engine
    can't lose an edit. */
export const sync = $state({ offline: false });

/**
 * A doc's body reaches the notes store as a bare store patch by default.
 * app/state.svelte replaces this with `app.applyDocBody` to remap folds and
 * clamp cursors.
 */
let applier: ((id: string, body: string, kind: WriteKind) => void) | null = null;

export function setBodyApplier(f: (id: string, body: string, kind: WriteKind) => void) {
	applier = f;
}

export function bodyApplier(): ((id: string, body: string, kind: WriteKind) => void) | null {
	return applier;
}

export interface SaveRecord {
	key: string;
	save: Save;
	/** This page created or extended the save. */
	mine: boolean;
	/** This page wrote every body the save has had. */
	own: boolean;
}

/** ./saves fills this slot; a spec without the queue reads the stored
    saves. */
let saveReader = (): SaveRecord[] =>
	Object.entries(storedSaves()).map(([key, save]) => ({ key, save, mine: false, own: false }));

export function setSaveReader(read: () => SaveRecord[]): void {
	saveReader = read;
}

export function readSaves(): SaveRecord[] {
	return saveReader();
}

/** Early edits are the edits this page made to a note before its doc was
    writable. They reach the doc through the note's save. */
export interface EarlyEdits {
	/** Null when no pane on this page shows the note. `steps` counts the line
	    tree's nodes from its root to its current node. */
	early(id: string): { steps: number; bound: boolean } | null;
	/** The cursor line before the first early edit, as an offset from the
	    first line the early edits change. */
	land(id: string): number | null;
	dropTree(id: string): void;
}

let earlyEdits: EarlyEdits | null = null;

export function setEarlyEdits(hooks: EarlyEdits | null): void {
	earlyEdits = hooks;
}

export function appEarlyEdits(): EarlyEdits | null {
	return earlyEdits;
}

/** An unbound editor session keeps these notes unwritable until it ends,
    so its stored typing reaches the doc through the save alone. */
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- read on demand, never rendered
export const heldWrites = new Set<string>();
