// ./docs.svelte (yjs and its providers) is a chunk of its own, and other
// modules must only call it through here. Until it loads, a function here
// that doesn't load it returns what it would for a doc that hasn't had its
// first sync, which callers treat as the REST fallback.

import { retryable, warmOnIdle } from '$lib/app/editor-chunk';
import { dropRejection, surfaceError } from '$lib/app/errors';

import { heldWrites } from './docs-shared.svelte';

import type { GoneDoc, NoteDoc } from './docs.svelte';
import type { NoteHistory } from './history';
import type { SaveEdit } from './unsynced';

export type { NoteDoc } from './docs.svelte';
export type { Anchor, NoteHistory, Walked } from './history';
export { setBodyApplier, setEarlyEdits, sync } from './docs-shared.svelte';

type DocsModule = typeof import('./docs.svelte');

let docs: DocsModule | null = null;

const loadDocs = retryable(() => import('./docs.svelte').then((m) => (docs = m)));

export function warmDocs() {
	warmOnIdle(loadDocs);
}

export const docsLoaded = (): Promise<unknown> => loadDocs();

/** `live` is null until the chunk loads, and again after release. Callers
    should read it each time they need the doc, and never keep it across an
    await. */
export interface NoteDocHandle {
	readonly live: NoteDoc | null;
	/** Resolves once the chunk has loaded and the doc has its real state, and
	    never after `release()`. */
	readonly whenReady: Promise<NoteDoc>;
	release(): void;
}

export const acquireDoc = (id: string): NoteDocHandle => held((m) => m.acquireDoc(id));

export const mintedDoc = (id: string, title: string): NoteDocHandle =>
	held((m) => m.mintedDoc(id, title));

function held(acquire: (m: DocsModule) => NoteDoc): NoteDocHandle {
	let inner: NoteDoc | null = null;
	let released = false;
	const whenReady = new Promise<NoteDoc>((resolve) => {
		loadDocs()
			.then((m) => {
				if (released) return;
				const doc = (inner = acquire(m));
				void doc.whenReady.then(() => {
					if (!released) resolve(doc);
				});
			})
			// Capture has no fallback, and its text stays in its fields until the chunk
			// loads; the notice says so.
			.catch(surfaceError('sync unavailable'));
	});
	return {
		get live() {
			return inner;
		},
		whenReady,
		release() {
			released = true;
			inner?.release();
			inner = null;
		}
	};
}

/** False until the chunk has loaded and the doc is writable. On false the
    caller extends a save. */
export function spliceBody(
	id: string,
	body: string,
	from?: string,
	tracked = false,
	save?: readonly string[]
): boolean {
	return docs?.spliceBody(id, body, from, tracked, save) ?? false;
}

export function noteHistory(id: string): NoteHistory | null {
	return docs?.noteHistory(id) ?? null;
}

export function flushStore(id: string): void {
	docs?.flushStore(id);
}

export function asOneUpdate<T>(id: string, write: () => T, tracked = false): T {
	return docs ? docs.asOneUpdate(id, write, tracked) : write();
}

export function writeTags(id: string, tags: string[]): boolean {
	return docs?.writeTags(id, tags) ?? false;
}

export function writeTyping(id: string, given: string): boolean {
	return docs?.writeTyping(id, given) ?? false;
}

export function typingHere(id: string): string | null {
	return docs?.typingHere(id) ?? null;
}

export function commitTitle(id: string): boolean {
	return docs?.commitTitle(id) ?? false;
}

export function linkInstead(id: string, title: string, keep: string | null): boolean {
	return docs?.linkInstead(id, title, keep) ?? false;
}

export function discardDoc(id: string): void {
	docs?.discardDoc(id);
}

export function dropDoc(id: string): void {
	if (docs) docs.dropDoc(id);
	else loadDocs().then((m) => m.dropDoc(id), dropRejection('sign-out still clears the copy'));
}

export function docEmpty(id: string): boolean {
	return docs?.docEmpty(id) ?? false;
}

export function docWritten(id: string): boolean {
	return docs?.docWritten(id) ?? false;
}

export function docSynced(id: string): boolean {
	return docs?.docSynced(id) ?? false;
}

export function holdWrites(id: string): () => void {
	heldWrites.add(id);
	docs?.recheckWritable(id);
	return () => {
		heldWrites.delete(id);
		docs?.recheckWritable(id);
	};
}

export function applyUpdates(id: string, updates: Uint8Array[], save: SaveEdit): number | null {
	return docs?.applyUpdates(id, updates, save) ?? null;
}

export function applyLocal(id: string, updates: Uint8Array[], save: SaveEdit): boolean {
	return docs?.applyLocal(id, updates, save) ?? false;
}

export function docContains(id: string, updates: Uint8Array[]): boolean {
	return docs?.docContains(id, updates) ?? false;
}

export async function pullDoc(id: string): Promise<void> {
	await docs?.pullDoc(id);
}

export function localState(id: string): Uint8Array | null {
	return docs?.localState(id) ?? null;
}

export function syncedState(id: string, updates: readonly string[]): Uint8Array | null {
	return docs?.syncedState(id, updates) ?? null;
}

export function docSettled(id: string, through: number): boolean {
	return docs?.docSettled(id, through) ?? false;
}

export async function offlineEdit(
	state: Uint8Array,
	updates: Uint8Array[],
	from: string,
	body: string,
	encrypted = false
): Promise<Uint8Array | null> {
	return (await loadDocs()).offlineEdit(state, updates, from, body, encrypted);
}

/** With no chunk loaded, no doc is open, and the note stays. */
export function emptyAt(id: string): Promise<boolean> {
	return docs ? docs.emptyAt(id) : Promise.resolve(false);
}

export async function logState(id: string): Promise<Uint8Array> {
	return (await loadDocs()).logState(id);
}

export function repairHeads(ids: string[]): void {
	loadDocs().then((m) => m.repairHeads(ids), dropRejection('the next listing asks again'));
}

/** Loads the chunk, so only call it for a note whose plaintext row requires a check. */
export async function docHas(id: string): Promise<{ mark: number | null; empty: boolean }> {
	return (await loadDocs()).docHas(id);
}

export async function goneDoc(id: string): Promise<GoneDoc | null> {
	return (await loadDocs()).goneDoc(id);
}

export async function keptAs(id: string, draft: string, text: string): Promise<void> {
	return (await loadDocs()).keptAs(id, draft, text);
}

/** True until the chunk loads, since no doc can be open. */
export function docsDelivered(): boolean {
	return docs?.delivered() ?? true;
}

export async function closeDocs(): Promise<void> {
	await docs?.closeAll();
}
