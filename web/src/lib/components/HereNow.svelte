<!-- The carets that show who else is on the page are hidden from a screen reader. -->
<script lang="ts" module>
	export const SETTLE_MS = 1200;

	export function hereLine(names: readonly string[]): string {
		if (names.length === 0) return '';
		const list =
			names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
		return `${list} ${names.length === 1 ? 'is' : 'are'} here`;
	}
</script>

<script lang="ts">
	let { here }: { here: readonly string[] } = $props();

	let said = $state('');
	let anyone = false;

	$effect(() => {
		const names = here;
		const t = setTimeout(() => {
			anyone ||= names.length > 0;
			said = names.length ? hereLine(names) : anyone ? 'no one else is here' : '';
		}, SETTLE_MS);
		return () => clearTimeout(t);
	});
</script>

<div class="here-now" role="status">{said}</div>

<style>
	.here-now {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
</style>
