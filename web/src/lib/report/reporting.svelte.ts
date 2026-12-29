import type { App, Surface } from '$lib/app/state.svelte';
import { session } from '$lib/auth/session.svelte';

/** Must not contain a note's text, a title, a tag or a query. */
export type ShellFacts = DeskFacts | PhoneFacts;

interface PhoneFacts {
	shell: 'phone';
	editing: boolean;
	keyboard: boolean;
	settings: boolean;
	search: boolean;
}

type Session = NonNullable<App['insert']>;

interface DeskFacts {
	shell: 'desktop';
	mode: App['mode'];
	overlay: App['overlay'];
	settingsPage: App['settingsPage'];
	surface: Surface['name'] | null;
	formatMenu: boolean;
	panes: App['panes'][number]['type'][];
	focus: number;
	firstPane: number;
	session: {
		on: Session['on'];
		caret: Session['caret'];
		how?: string;
		bound?: boolean;
		lines: [first: number, last: number] | null;
	} | null;
}

export const REPORT_SEEN = 'ashtwin-report-seen';

class Reporting {
	open = $state(false);
	/** Kept after a cancel, so the next report starts with it. */
	message = $state('');

	start() {
		if (!session.required) this.open = true;
	}

	close() {
		this.open = false;
	}
}

export const reporting = new Reporting();
