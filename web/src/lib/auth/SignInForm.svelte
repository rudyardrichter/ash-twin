<!-- A home-screen app on iOS keeps its own cookie jar, so it can open
     signed out while Safari is signed in. -->
<script lang="ts">
	import { notifyError, notifySuccess } from '$lib/haptics';

	import type { User } from './apert';
	import { type Attempt, auth, describe, detailOf } from './auth';

	let {
		onsignedin,
		newDevice = false
	}: {
		onsignedin: (user: User) => void;
		newDevice?: boolean;
	} = $props();

	let attempt = $state<Attempt>({ step: 'idle' });
	let failedOnce = $state(false);

	async function signIn() {
		attempt = { step: 'busy' };
		try {
			const user = await auth.login();
			void notifySuccess();
			onsignedin(user);
		} catch (err) {
			void notifyError();
			attempt = { step: 'failed', error: describe(err), detail: detailOf(err) };
			failedOnce = true;
		}
	}
</script>

<button
	type="button"
	class="primary"
	disabled={attempt.step === 'busy'}
	onclick={() => void signIn()}
>
	Sign in with a passkey
</button>
{#if attempt.step === 'failed' && attempt.error}<p class="error" role="alert">
		{attempt.error}{#if attempt.detail}<small class="detail">{attempt.detail}</small>{/if}
	</p>{/if}
{#if newDevice && failedOnce}
	<section>
		<h2>New device</h2>
		<ol>
			<li>On a device where you're signed in, open settings.</li>
			<li>Press "Add another device".</li>
			<li>Scan its code with this device.</li>
		</ol>
	</section>
{/if}

<style>
	h2 {
		margin: 0 0 var(--space-1);
		font: 400 calc(0.625rem * var(--ui-scale)) var(--mono);
		letter-spacing: 0.12em;
		text-transform: uppercase;
		color: var(--muted);
	}
	ol {
		list-style: decimal;
		margin: 0;
		padding-left: 1.25em;
		line-height: 1.5;
	}
</style>
