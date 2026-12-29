import { pushState, replaceState } from '$app/navigation';
import { page } from '$app/state';

import type { SettingsPage } from '$lib/app/settings';

class MobileShell {
	/** The note view swaps its whole screen for a buffer, so its rail must go
	    with the swap and not wait for `keys`. */
	editing = $state(false);
	/** The software keyboard is up, from keyboard.ts's measurement. */
	keys = $state(false);
	/** The settings sheet has its own history entry, so back closes it. A page
	    of the sheet has one more, so back from it shows the first page. */
	get settings(): boolean {
		return page.state.settings !== undefined;
	}
	get settingsPage(): SettingsPage | null {
		const at = page.state.settings;
		return at === undefined || at === true ? null : at;
	}
}

export const shell = new MobileShell();

/** The history entry that a close has left. `page.state` is this entry until
    the browser has gone back, and a close or an open from it would act on an
    entry that is about to go. */
let left: App.PageState | null = null;

export function openSettings(to?: SettingsPage): void {
	if (page.state === left) return;
	if (!shell.settings) pushState('', { settings: true });
	if (to) openSettingsPage(to);
}

export function openSettingsPage(to: SettingsPage): void {
	if (!shell.settings || page.state === left) return;
	(shell.settingsPage ? replaceState : pushState)('', { settings: to });
}

export function settingsBack(): void {
	if (shell.settings) history.back();
}

export function closeSettings(): void {
	if (!shell.settings || page.state === left) return;
	left = page.state;
	if (shell.settingsPage) history.go(-2);
	else history.back();
}
