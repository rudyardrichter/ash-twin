import { track } from '$lib/auth/session.svelte';
import { notes } from './store.svelte';

const REFETCH_MS = 60_000;

/** The timer is needed because no browser event fires when a server recovers from a 5xx. */
export function refetchWhileCached(refetch: () => void): () => void {
	const again = () => {
		if (notes.cached) refetch();
	};
	window.addEventListener('online', again);
	const timer = setInterval(again, REFETCH_MS);
	const untrack = track({ pending: () => false, retry: again });
	return () => {
		window.removeEventListener('online', again);
		clearInterval(timer);
		untrack();
	};
}
