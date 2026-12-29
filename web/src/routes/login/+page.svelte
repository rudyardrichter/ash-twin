<script lang="ts">
	import { admit, type Refused } from '$lib/auth/admit';
	import type { User } from '$lib/auth/apert';
	import AuthFrame from '$lib/auth/AuthFrame.svelte';
	import { safeNext } from '$lib/auth/next';
	import { deviceUnsent } from '$lib/auth/remembered';
	import SignInForm from '$lib/auth/SignInForm.svelte';
	import Stranger from '$lib/auth/Stranger.svelte';

	let refused = $state<Refused | null>(null);

	async function go(user: User) {
		refused = await admit(user, await deviceUnsent());
		if (refused) return;
		const next = new URLSearchParams(location.search).get('next');
		location.replace(safeNext(next, location.origin));
	}
</script>

<AuthFrame>
	{#if refused}
		<Stranger {refused} onsignedin={(user) => void go(user)} />
	{:else}
		<SignInForm newDevice onsignedin={(user) => void go(user)} />
	{/if}
</AuthFrame>
