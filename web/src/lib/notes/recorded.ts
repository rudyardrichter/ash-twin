import { ENCRYPTION } from '$lib/keys/state.svelte';

/** The device's record that the person turned encryption on. The mirror
    `keys.on` is false until the keychain publishes. With no user, as on a
    server without accounts, the device has no keychain and no record. */
export async function recordedOn(): Promise<boolean> {
	if (!ENCRYPTION) return false;
	return (await (await import('$lib/keys/sync')).chain())?.on ?? false;
}
