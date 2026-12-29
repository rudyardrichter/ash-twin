import { flushSync } from 'svelte';

/** Runs `write`, then `read` as a teardown of the batch that `write` began. */
export function teardownAfter(write: () => void, read: () => void): void {
	let mounted = $state(true);
	const stop = $effect.root(() => {
		$effect(() => (mounted ? read : undefined));
	});
	flushSync();
	write();
	mounted = false;
	flushSync();
	stop();
}
