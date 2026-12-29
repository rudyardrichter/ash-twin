<!-- For a link or a sign-in `next` to this page. Settings is a sheet over
     the list. -->
<script lang="ts">
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';

	import { openSettings } from '$lib/mobile/shell.svelte';

	onMount(() => {
		void goto(resolve('/m/notes'), { replaceState: true }).then(() => openSettings());
	});
</script>
