import { isEscChord, isSettingsChord } from '$lib/dom';
import { reporting } from '$lib/report/reporting.svelte';
import { color } from '../color.svelte';
import { surfaceError } from '../errors';
import type { App } from '../state.svelte';

/** Keep these in the order the strip draws them. */
export const NAV_TOP = ['search', 'new note', 'pin'] as const;
export const NAV_FOOT = ['report', 'help', 'settings'] as const;
export type NavAction = 'all' | (typeof NAV_TOP)[number] | (typeof NAV_FOOT)[number];

export interface Pinned {
	q: string;
	label: string;
}

const LABEL_CHARS = 18;

function pinnedQueries(): Pinned[] {
	return color.pins.map((q) => ({
		q,
		label: q.length > LABEL_CHARS ? `${q.slice(0, LABEL_CHARS - 1)}…` : q
	}));
}

export function pinnable(app: App): string | null {
	const p = app.focused();
	return p?.type === 'query' && p.q ? p.q : null;
}

export function togglePin(q: string) {
	void color.togglePin(q).catch(surfaceError('Your pins did not save.'));
}

/** Keep this in drawing order; Rail.svelte and RailFocus both index into it. */
export function navOrder(): (NavAction | Pinned)[] {
	return ['all', ...NAV_TOP, ...pinnedQueries(), ...NAV_FOOT];
}

const keyOf = (item: NavAction | Pinned) => (typeof item === 'object' ? `q:${item.q}` : item);

export function runNav(app: App, i: number) {
	app.railFocus?.close();
	const item = navOrder()[i];
	if (item === 'all') app.openQuery('');
	else if (typeof item === 'object') app.openQuery(item.q);
	else if (item === 'search') {
		app.grammar.clear();
		app.overlay = 'palette';
	} else if (item === 'new note') {
		app.grammar.clear();
		app.newNote();
	} else if (item === 'pin') {
		const q = pinnable(app);
		if (q !== null) togglePin(q);
	} else if (item === 'report') reporting.start();
	else if (item === 'help') app.overlay = 'help';
	else if (item === 'settings') app.openSettings();
}

/** Vim's keyboard focus on the nav; ` opens it. */
export class RailFocus {
	readonly name = 'nav';
	#key = $state('all');
	#at = 0;
	/** Pins can change while the nav has focus. */
	readonly sel = $derived.by(() => {
		const order = navOrder();
		const i = order.findIndex((item) => keyOf(item) === this.#key);
		return i >= 0 ? i : Math.min(this.#at, order.length - 1);
	});

	constructor(private app: App) {}

	#select(i: number) {
		const order = navOrder();
		this.#at = Math.max(0, Math.min(i, order.length - 1));
		this.#key = keyOf(order[this.#at]!);
	}

	close() {
		this.app.dismiss(this);
	}

	onKey(e: KeyboardEvent): boolean {
		const k = e.key;
		if (k === 'j' || k === 'ArrowDown' || k === 'ArrowRight') this.#select(this.sel + 1);
		else if (k === 'k' || k === 'ArrowUp' || k === 'ArrowLeft') this.#select(this.sel - 1);
		else if (k === 'Enter' || k === 'l') runNav(this.app, this.sel);
		else if (k === '/') {
			this.close();
			this.app.overlay = 'cmdline';
		} else if (isSettingsChord(e) || ((k === ',' || k === '?') && !e.ctrlKey && !e.altKey)) {
			runNav(this.app, navOrder().indexOf(k === ',' ? 'settings' : 'help'));
		} else if (isEscChord(e) || k === '`' || k === 'h') this.close();
		e.preventDefault();
		return true;
	}
}
