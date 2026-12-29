<!-- The table samples are drawn in SVG, because the rules in tables.css are
     scoped to <html data-tables>, which a nested sample can't override. -->
<script lang="ts">
	import type { SettingsRow } from '$lib/app/settings';

	import Twins from './Twins.svelte';

	let { row, i }: { row: SettingsRow; i: number } = $props();

	const value = $derived(row.values[i]!);
	const k = $derived(row.options.length > 1 ? i / (row.options.length - 1) : 0);
	const sizeFace: Partial<Record<string, string>> = {
		noteSize: 'var(--serif)',
		headingSize: 'var(--serif-h)',
		titleSize: 'var(--serif-t)',
		listSize: 'var(--list-face)',
		uiSize: 'var(--sans)'
	};
</script>

<span class="sample" aria-hidden="true">
	{#if row.kind === 'face'}
		<span class="ag" style={row.styleOf?.(i)}>Ag</span>
	{:else if row.key === 'uiBox'}
		<span class="button" style:--k={k}><i></i></span>
	{:else if row.kind === 'size'}
		<span class="a" style:--k={k} style:font-family={sizeFace[row.key]}>A</span>
	{:else if row.key === 'justify'}
		<span class="para">
			{#each value === 'off' ? [96, 78, 90, 64, 86, 44] : [100, 100, 100, 100, 100, 44] as w, li (li)}
				<i class:hy={value === 'kp-hyphen' && (li === 1 || li === 3)} style:width="{w}%"></i>
			{/each}
		</span>
	{:else if row.key === 'breaks'}
		<span class="para">
			{#each value === 'on' ? [62, 34, 80, 48] : [96, 90, 94, 58] as w, li (li)}
				<i style:width="{w}%"></i>
			{/each}
		</span>
	{:else if row.key === 'bullets'}
		<span class="para items" class:dash={value === 'dash'}>
			{#each [72, 50, 64] as w, li (li)}
				<i style:width="{w}%"></i>
			{/each}
		</span>
	{:else if row.key === 'tables'}
		<svg class="table" viewBox="0 0 56 34">
			{#if value === 'frame' || value === 'grid'}
				<rect class="head-wash" x="0.5" y="0.5" width="55" height="9" />
				<rect class="rule" x="0.5" y="0.5" width="55" height="33" rx="2" fill="none" />
			{/if}
			{#if value === 'ledger'}
				<rect class="zebra" x="0" y="17" width="56" height="7.5" />
			{/if}
			{#if value === 'booktabs'}
				<line class="heavy" x1="0" y1="1" x2="56" y2="1" />
				<line class="heavy" x1="0" y1="33" x2="56" y2="33" />
			{/if}
			{#if value === 'ledger'}
				<line class="brass" x1="0" y1="10" x2="56" y2="10" />
			{:else}
				<line class="rule" x1="0" y1="10" x2="56" y2="10" />
			{/if}
			{#if value === 'rules' || value === 'frame' || value === 'grid'}
				<line class="rule" x1="0" y1="17.5" x2="56" y2="17.5" />
				<line class="rule" x1="0" y1="25" x2="56" y2="25" />
			{/if}
			{#if value === 'grid'}
				<line class="rule" x1="28" y1="0" x2="28" y2="34" />
			{/if}
			{#each [5.5, 14, 21.5, 29] as y, ri (ri)}
				<rect
					class={ri === 0 ? (value === 'ledger' ? 'cell-brass' : 'cell-head') : 'cell'}
					x="5"
					{y}
					width="14"
					height="1.6"
				/>
				<rect
					class={ri === 0 ? (value === 'ledger' ? 'cell-brass' : 'cell-head') : 'cell'}
					x="38"
					{y}
					width="12"
					height="1.6"
				/>
			{/each}
		</svg>
	{:else if row.key === 'theme'}
		<span class="pages">
			{#each value === 'system' ? ['light', 'dark'] : [value] as scheme (scheme)}
				<span class="page" class:half={value === 'system'} style:color-scheme={scheme}>
					<i></i><i></i><i style:width="60%"></i>
				</span>
			{/each}
		</span>
	{:else if row.key === 'nav'}
		<span class="wire" class:strip={value === 'strip'}><i class="nav"></i><i class="pane"></i></span
		>
	{:else if row.key === 'gutter'}
		<span class="wire gutter">
			<span class="tabs {value}">
				{#each value === 'folders' ? [1, 1, 1, 1, 1] : value === 'spines' ? [44, 70, 34] : [8, 7, 6, 5] as v, ti (ti)}
					<i
						style:height={value === 'spines' ? `${v}%` : null}
						style:width={value === 'accordion' ? `${v}px` : null}
					></i>
				{/each}
			</span>
			<i class="pane"></i>
		</span>
	{:else if row.key === 'vim'}
		{#if value === 'on'}
			<span class="keys"><kbd>h</kbd><kbd>j</kbd><kbd>k</kbd><kbd>l</kbd></span>
		{:else}
			<span class="click">Click a line<i></i></span>
		{/if}
	{:else if row.key === 'twins'}
		<Twins off={value === 'off'} />
	{:else if row.key === 'formatBar'}
		<span class="wire note">
			<i class="pane"></i>
			{#if value === 'on'}<span class="bar"><b>B</b><em>I</em></span>{/if}
		</span>
	{:else if row.key === 'spellcheck'}
		<span class="word" class:marked={value === 'on'}>speling</span>
	{/if}
</span>

<style>
	.sample {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 100%;
		min-height: calc(34px * var(--box-scale));
		--twins-box: calc(34px * var(--box-scale));
		--twins-size: var(--twins-box);
		color: var(--ink);
	}
	.ag {
		font-size: calc(21px * var(--ui-scale));
		line-height: 1;
	}
	.a {
		align-self: flex-end;
		font-size: calc((11px + 13px * var(--k)) * var(--ui-scale));
		line-height: 1;
	}
	.button {
		display: flex;
		align-items: center;
		justify-content: center;
		width: calc((26px + 18px * var(--k)) * var(--box-scale));
		height: calc((13px + 10px * var(--k)) * var(--box-scale));
		border: 1.5px solid currentColor;
		border-radius: var(--radius-sm);
	}
	.button i {
		width: 46%;
		height: 2.5px;
		border-radius: 2px;
		background: currentColor;
	}
	.para {
		display: flex;
		flex-direction: column;
		gap: 3px;
		width: calc(56px * var(--box-scale));
		padding-right: 6px;
	}
	.para i {
		position: relative;
		height: 2.5px;
		border-radius: 2px;
		background: color-mix(in srgb, var(--muted) 60%, transparent);
	}
	.para i.hy::after {
		content: '';
		position: absolute;
		top: 0.5px;
		right: -5px;
		width: 3.5px;
		height: 1.5px;
		background: var(--ink);
	}
	.items {
		padding-left: 9px;
	}
	.items i::before {
		content: '';
		position: absolute;
		top: 0;
		left: -7px;
		width: 2.5px;
		height: 2.5px;
		border-radius: 50%;
		background: var(--ink);
	}
	.items.dash i::before {
		top: 0.5px;
		left: -9px;
		width: 5px;
		height: 1.5px;
		border-radius: 0;
	}
	.table {
		width: calc(56px * var(--box-scale));
		height: calc(34px * var(--box-scale));
		overflow: visible;
	}
	.table .rule {
		stroke: var(--hairline);
		stroke-width: 1;
	}
	.table .heavy {
		stroke: var(--ink);
		stroke-width: 1.5;
	}
	.table .brass {
		stroke: var(--brass);
		stroke-width: 1;
	}
	.table .head-wash {
		fill: color-mix(in srgb, var(--hairline) 38%, transparent);
	}
	.table .zebra {
		fill: color-mix(in srgb, var(--hairline) 30%, transparent);
	}
	.table .cell {
		fill: color-mix(in srgb, var(--muted) 55%, transparent);
	}
	.table .cell-head {
		fill: var(--ink);
	}
	.table .cell-brass {
		fill: var(--brass-fill);
	}
	.pages {
		display: flex;
	}
	.page {
		display: flex;
		flex-direction: column;
		gap: 3px;
		width: calc(46px * var(--box-scale));
		height: calc(30px * var(--box-scale));
		padding: 5px;
		border: 1px solid var(--hairline);
		border-radius: 4px;
		background: var(--surface);
	}
	.page.half {
		width: calc(23px * var(--box-scale));
	}
	.page.half:first-child {
		border-right: 0;
		border-radius: 4px 0 0 4px;
	}
	.page.half:last-child {
		border-radius: 0 4px 4px 0;
	}
	.page i {
		height: 2.5px;
		border-radius: 2px;
		background: color-mix(in srgb, var(--ink) 55%, transparent);
	}
	.wire {
		display: grid;
		grid-template-columns: 9px 1fr;
		width: calc(58px * var(--box-scale));
		height: calc(34px * var(--box-scale));
		overflow: hidden;
		border: 1px solid var(--hairline);
		border-radius: 4px;
		background: var(--ground);
	}
	.wire.strip {
		grid-template-columns: 1fr;
		grid-template-rows: 7px 1fr;
	}
	.wire .nav {
		background: color-mix(in srgb, var(--muted) 26%, var(--ground));
	}
	.wire .pane {
		margin: 4px;
		border: 1px solid var(--hairline);
		border-radius: 2px;
		background: var(--surface);
	}
	.wire.gutter {
		grid-template-columns: 18px 1fr;
	}
	.wire.note {
		grid-template: 1fr / 1fr;
	}
	.wire.note > * {
		grid-area: 1 / 1;
	}
	.bar {
		display: flex;
		gap: 5px;
		place-self: end center;
		margin-bottom: 6px;
		padding: 1px 5px;
		border: 1px solid var(--muted);
		border-radius: 3px;
		background: var(--surface);
		font: 400 calc(9px * var(--box-scale)) / 1 var(--serif);
	}
	.word {
		font: 400 calc(14px * var(--ui-scale)) var(--serif);
	}
	.word.marked {
		text-decoration: underline wavy var(--brass) 1px;
		text-underline-offset: 3px;
	}
	.tabs {
		display: flex;
		gap: 1.5px;
		padding: 4px 0 4px 4px;
	}
	.tabs i {
		display: block;
		border: 1px solid var(--hairline);
		background: var(--surface);
	}
	.tabs.folders {
		flex-direction: column;
	}
	.tabs.folders i {
		height: 5px;
		margin-bottom: -2px;
		border-radius: 2px 2px 0 0;
	}
	.tabs.spines {
		align-items: flex-end;
	}
	.tabs.spines i {
		width: 5px;
		border-radius: 2px;
	}
	.tabs.accordion {
		gap: 1px;
	}
	.keys {
		display: flex;
		gap: 3px;
	}
	kbd {
		padding: 1px 5px;
		border: 1px solid var(--hairline);
		border-bottom-width: 2px;
		border-radius: var(--radius-sm);
		background: var(--surface);
		font: 500 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--ink);
	}
	.click {
		display: inline-flex;
		align-items: center;
		gap: 1px;
		font: 400 calc(12px * var(--ui-scale)) var(--serif);
	}
	.click i {
		display: inline-block;
		width: 1.5px;
		height: 1.1em;
		background: var(--ink);
	}
</style>
