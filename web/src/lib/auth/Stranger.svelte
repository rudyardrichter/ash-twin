<script lang="ts">
	import type { User } from './apert';
	import { account, signOutAnyway, signOutFailed } from './account.svelte';
	import type { Refused } from './admit';
	import SignInForm from './SignInForm.svelte';

	let { refused, onsignedin }: { refused: Refused; onsignedin: (user: User) => void } = $props();

	const handle = $derived(refused.owner?.handle);
</script>

<p role="alert">
	{#if refused.why === 'unsent'}
		This session has unsaved work from @{handle}; log in to continue.
	{:else if handle}
		This device has @{handle}'s encryption keys. Sign in as @{handle} to keep them.
	{:else}
		This device has another account's encryption keys. Sign in to that account to keep them.
	{/if}
</p>
<SignInForm {onsignedin} />
<button
	type="button"
	class="link"
	disabled={account.leaving !== 'idle'}
	onclick={() => void signOutAnyway().catch(signOutFailed)}
>
	Sign out anyway
</button>
