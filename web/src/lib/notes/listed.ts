// The encrypted notes that this device has data of. The store only accepts a
// plaintext row for such a note after a check, so a malicious server that
// marks one plaintext gets none of its text from this device.

import { onWipeElsewhere, signedOutElsewhere } from '$lib/auth/session.svelte';

import { SharedList } from './shared-list';

// Browser test files share one origin and reuse note ids.
const KEY =
	import.meta.env.MODE === 'test' ? `ashtwin:encrypted:${Math.random()}` : 'ashtwin:encrypted';

const list = new SharedList(KEY, true);
const refused = new Set<string>();
/** The ids that this tab listed since another tab last removed them. */
const asserted = new Set<string>();

/** True also for an id that storage failed to write. Nothing of its note may
    be sent in plaintext, though no transport starts for it. */
export const listed = (id: string): boolean => list.has(id) || refused.has(id);

/** Like `listed`, but reads storage. */
export const listedNow = (id: string): boolean => list.hasNow(id) || refused.has(id);

export const anyListed = (): boolean => list.size > 0 || refused.size > 0;

export const listedIds = (): string[] => [...list.ids(), ...refused];

/** Call before the create, the transport's first request or the stored write.
    False when storage fails to write the id, and then for the rest of this page
    load. */
export function enlist(id: string): boolean {
	if (refused.has(id)) return false;
	// No storage read for an id that the tab has as listed, so opening a doc
	// doesn't cost more as the list grows.
	if (!list.has(id) && !list.add(id)) {
		refused.add(id);
		return false;
	}
	asserted.add(id);
	return true;
}

/** Only for a row that passed its check, or a doc whose database is deleted.
    An id that storage failed to write stays listed until the page loads
    again, since the page can have a write of the note that is only in memory. */
export function unlist(id: string): void {
	asserted.delete(id);
	list.delete([id]);
}

// Another tab's check can remove an id just before this tab stores data of the
// note, so this tab lists the id again. Once only, or two tabs could undo each
// other forever. After a wipe in another tab, this tab puts none back.
list.onChange(({ removed, own }) => {
	if (own || signedOutElsewhere()) return;
	for (const id of removed) if (asserted.delete(id)) list.add(id);
});
onWipeElsewhere(() => asserted.clear());

/** Calls `f` with each id that this tab or another tab listed. */
export function onListed(f: (ids: string[]) => void): () => void {
	return list.onChange(({ added }) => {
		if (added.length > 0) f(added);
	});
}
