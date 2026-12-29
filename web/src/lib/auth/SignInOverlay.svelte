<!-- Signs in over the running app, so its unsaved writes in memory survive. -->
<script lang="ts">
	import { notes } from '$lib/notes/store.svelte';

	import type { User } from './apert';
	import { account } from './account.svelte';
	import { admit, type Refused } from './admit';
	import AuthFrame from './AuthFrame.svelte';
	import { signedIn } from './session.svelte';
	import SignInForm from './SignInForm.svelte';
	import Stranger from './Stranger.svelte';

	let refused = $state<Refused | null>(null);

	async function resume(user: User) {
		// A running page can have unsaved writes in memory that no check can detect.
		refused = await admit(user, true);
		if (refused) return;
		account.user = user;
		notes.self ??= user.id;
		signedIn();
	}
</script>

<AuthFrame modal>
	{#if refused}
		<Stranger {refused} onsignedin={resume} />
	{:else}
		<p>You are signed out.</p>
		<SignInForm onsignedin={resume} />
	{/if}
</AuthFrame>
