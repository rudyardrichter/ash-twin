import type { ShellFacts } from '$lib/report/reporting.svelte';

import { app } from './state.svelte';

export function deskFacts(): ShellFacts {
	const s = app.insert;
	const block = s?.on === 'note' ? s.block : undefined;
	return {
		shell: 'desktop',
		mode: app.mode,
		overlay: app.overlay,
		settingsPage: app.settingsPage,
		surface: app.surface?.name ?? null,
		formatMenu: app.formatMenu !== null,
		panes: app.panes.map((p) => p.type),
		focus: app.focus,
		firstPane: app.ws,
		session: s && {
			on: s.on,
			caret: s.caret,
			...(s.on === 'note' ? { how: s.how, bound: s.bound === true } : {}),
			lines: block ? [block.line, block.lend] : null
		}
	};
}
