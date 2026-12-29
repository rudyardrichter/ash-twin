import { untrack } from 'svelte';

import type { Ink } from './author-links';

export function watchInks(
	drawn: () => ReadonlyMap<string, string | null>,
	ink: Ink,
	stale: () => void
): () => void {
	return $effect.root(() => {
		$effect(() => {
			// tracks the corpus and the stub map even while nothing is drawn
			ink('');
			let changed = false;
			for (const [title, color] of drawn()) changed = ink(title) !== color || changed;
			if (changed) untrack(stale);
		});
	});
}
