<script lang="ts">
	import { chordLabel, NO_FORMATS, watchFormats } from '$lib/app/format';
	import { notice } from '$lib/app/notice.svelte';
	import { app } from '$lib/app/state.svelte';
	import { isEscChord, targetEl } from '$lib/dom';
	import FormatButtons from './FormatButtons.svelte';

	const MODIFIERS = new Set(['Shift', 'Meta', 'Alt', 'Control']);

	const m = $derived(app.formatMenu);
	const editor = $derived(app.insert?.on === 'note' ? (app.insert.editor ?? null) : null);
	let w = $state(0);
	let h = $state(0);
	const left = $derived(m ? Math.max(0, m.x + w > app.viewport.w ? m.x - w : m.x) : 0);
	const top = $derived(m ? Math.max(0, m.y + h > app.viewport.h ? m.y - h : m.y) : 0);

	const close = () => (app.formatMenu = null);
	let now = $state(NO_FORMATS);

	$effect(() => (m && editor ? watchFormats(editor, (f) => (now = f)) : undefined));

	// The editor keeps focus and ends the session on Esc, so this capture
	// listener stops Esc first.
	$effect(() => {
		if (!m) return;
		const away = (e: Event) => {
			if (!targetEl(e)?.closest('.format-menu')) close();
		};
		const key = (e: KeyboardEvent) => {
			if (MODIFIERS.has(e.key)) return;
			if (isEscChord(e)) {
				e.preventDefault();
				e.stopPropagation();
			}
			close();
		};
		document.addEventListener('pointerdown', away, true);
		document.addEventListener('wheel', away, true);
		window.addEventListener('keydown', key, true);
		return () => {
			document.removeEventListener('pointerdown', away, true);
			document.removeEventListener('wheel', away, true);
			window.removeEventListener('keydown', key, true);
		};
	});

	function clip(verb: 'cut' | 'copy') {
		close();
		document.execCommand(verb);
	}

	async function paste() {
		close();
		const field = document.activeElement;
		const data = new DataTransfer();
		try {
			for (const item of await navigator.clipboard.read())
				for (const type of item.types) {
					const blob = await item.getType(type);
					if (type === 'text/plain') data.setData(type, await blob.text());
					else if (type.startsWith('image/'))
						data.items.add(new File([blob], `pasted.${type.slice(6)}`, { type }));
				}
		} catch {
			// permission denied, or no read() in this browser
		}
		if (!data.items.length) {
			notice.flash(`Paste with ${chordLabel({ key: 'v' })}`);
			return;
		}
		field?.dispatchEvent(
			new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
		);
	}
</script>

{#if m && editor}
	<div
		class="format-menu menu-card"
		role="menu"
		aria-label="format"
		tabindex="-1"
		style:left="{left}px"
		style:top="{top}px"
		bind:offsetWidth={w}
		bind:offsetHeight={h}
		onmousedown={(e) => e.preventDefault()}
		oncontextmenu={(e) => e.preventDefault()}
	>
		<div class="strip"><FormatButtons {editor} {now} set="marks" onrun={close} /></div>
		<div class="strip"><FormatButtons {editor} {now} set="kinds" onrun={close} /></div>
		<hr />
		<button type="button" role="menuitem" class="item" onclick={() => clip('cut')}
			>cut<kbd>{chordLabel({ key: 'x' })}</kbd></button
		>
		<button type="button" role="menuitem" class="item" onclick={() => clip('copy')}
			>copy<kbd>{chordLabel({ key: 'c' })}</kbd></button
		>
		<button type="button" role="menuitem" class="item" onclick={paste}
			>paste<kbd>{chordLabel({ key: 'v' })}</kbd></button
		>
		<p class="hint">⇧ right-click: browser menu</p>
	</div>
{/if}

<style>
	.format-menu {
		position: fixed;
		z-index: 600;
	}
	.strip {
		display: flex;
		gap: 2px;
	}
	hr {
		margin: 4px 2px;
		border: 0;
		border-top: 1px solid var(--hairline);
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
	.hint {
		margin: 4px 10px 2px;
		font: 400 calc(11px * var(--ui-scale)) var(--mono);
		color: var(--muted);
	}
</style>
