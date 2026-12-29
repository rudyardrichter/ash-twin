<script lang="ts">
	import { prefs } from '$lib/app/prefs.svelte';
	import { app } from '$lib/app/state.svelte';
	import { targetEl } from '$lib/dom';

	const m = $derived(app.lineMenu);
	let w = $state(0);
	let h = $state(0);
	const left = $derived(m ? Math.max(0, m.x + w > app.viewport.w ? m.x - w : m.x) : 0);
	const top = $derived(m ? Math.max(0, m.y + h > app.viewport.h ? m.y - h : m.y) : 0);

	// a menu whose pane closed would keep the keyboard with nothing to act on
	$effect(() => {
		if (m && !app.panes.includes(m.pane)) m.close();
	});

	// closes on scroll because it's pinned to the viewport, not the text
	$effect(() => {
		if (!m) return;
		const away = (e: Event) => {
			if (!targetEl(e)?.closest('.line-menu')) m.close();
		};
		document.addEventListener('pointerdown', away, true);
		document.addEventListener('wheel', away, true);
		return () => {
			document.removeEventListener('pointerdown', away, true);
			document.removeEventListener('wheel', away, true);
		};
	});
</script>

{#if m}
	<div
		class="line-menu menu-card"
		role="menu"
		aria-label="line actions"
		tabindex="-1"
		style:left="{left}px"
		style:top="{top}px"
		bind:offsetWidth={w}
		bind:offsetHeight={h}
		onmousedown={(e) => e.preventDefault()}
		oncontextmenu={(e) => e.preventDefault()}
	>
		{#each m.items as it, i (it.id)}
			<button
				type="button"
				role="menuitem"
				class="item"
				class:sel={i === m.cur}
				onpointerenter={() => (m.cur = i)}
				onclick={() => m.activate(i)}
				>{it.label}{#if prefs.vim === 'on' && it.key}<kbd>{it.key}</kbd>{/if}</button
			>
		{/each}
	</div>
{/if}

<style>
	.line-menu {
		position: fixed;
		z-index: 600;
	}
	.item {
		display: flex;
		justify-content: space-between;
		gap: 24px;
	}
	kbd {
		font: inherit;
		color: var(--muted);
	}
</style>
