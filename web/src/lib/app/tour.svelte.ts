import { SvelteSet } from 'svelte/reactivity';

import { remembered } from '$lib/auth/remembered';
import {
	listPrefix,
	parseBlocks,
	TASK_RE,
	wikilinkTitles,
	type Block,
	type ListItem
} from '$lib/notes/md';
import { notes } from '$lib/notes/store.svelte';
import type { Note } from '$lib/notes/types';

import { color } from './color.svelte';
import { dropRejection } from './errors';
import { chordLabel } from './format';

export const EDIT = 0;
export const CREATE = 1;
export const LINK = 2;
export const FOLLOW = 3;
export const FIND = 4;
export const HELP = 5;

/** The items as onboarding writes them (WELCOME_BODY in server/src/api.rs).
    The walk finds them by this text, so a task the user adds doesn't move an item. */
export const SEEDED: readonly string[] = [
	'Click inside the note and type something. It saves by itself.',
	'Press ⌘K (Ctrl+K on Windows and Linux), type a title, and press enter to create.',
	'Back on this note, type `[[` and type the title of the new note to link to it.',
	'Click that link, and the note opens in a pane to the right.',
	'Press ⌘K (Ctrl+K on Windows and Linux) and type part of a title to find a note again.',
	'Press ? on desktop to see available keyboard shortcuts.'
];

/** Some users' welcome notes contain this exact text, so don't edit or delete it. */
const BEFORE: Partial<Record<number, string>> = {
	[CREATE]: 'Press ⌘K, type a title, and press enter to create.',
	[LINK]: 'Back on this note, type `[[` and pick type the title of the new note to link to it.',
	[FIND]: 'Press ⌘K and type part of a title to find a note again.',
	[HELP]: 'Press ? on desktop to see every key.'
};

export const HINTS: readonly (readonly [key: string, label: string])[] = [
	['click', 'write a line'],
	[chordLabel({ key: 'k' }), 'find or create'],
	['[[', 'link a note'],
	['click', 'open the link'],
	[chordLabel({ key: 'k' }), 'find a note'],
	['?', 'every key']
];

export interface Todo {
	line: number;
	done: boolean;
	/** The item's text after its box. */
	text: string;
}

/** Parses task-list lines the same way a checkbox click does. */
export function todosOf(body: string): Todo[] {
	const out: Todo[] = [];
	body.split('\n').forEach((src, line) => {
		const prefix = listPrefix(src);
		const m = prefix ? src.slice(prefix.length).match(TASK_RE) : null;
		if (m) out.push({ line, done: m[1] !== ' ', text: m[2] ?? '' });
	});
	return out;
}

/** The user types into the `EDIT` and `LINK` items, so their text can change. */
export function itemsOf(body: string): (Todo | null)[] {
	const todos = todosOf(body);
	const reads = (text: string | undefined) => todos.find((td) => td.text === text);
	const items = SEEDED.map((t, i) => reads(t) ?? reads(BEFORE[i]) ?? null);
	for (const i of [EDIT, LINK]) items[i] ??= byPlace(body, todos, items, i);
	return items;
}

/** An empty box that Enter opened is never the rewritten item. */
function byPlace(body: string, todos: Todo[], items: (Todo | null)[], i: number): Todo | null {
	let before: Todo | null = null;
	for (let j = i - 1; j >= 0 && !before; j--) before = items[j] ?? null;
	const after = items.slice(i + 1).find((t) => t !== null) ?? null;
	const anchor = before ?? after;
	if (!anchor) return null;
	const blocks = parseBlocks(body);
	const list = listHolding(blocks, anchor.line);
	let best: Todo | null = null;
	let most = -1;
	for (const t of todos) {
		if (before && t.line <= before.line) continue;
		if (after && t.line >= after.line) break;
		if (!t.text.trim() || listHolding(blocks, t.line) !== list) continue;
		const k = kept(t.text, SEEDED[i]!);
		if (k > most) [best, most] = [t, k];
	}
	return best;
}

function kept(text: string, seeded: string): number {
	const n = Math.min(text.length, seeded.length);
	let head = 0;
	while (head < n && text[head] === seeded[head]) head++;
	let tail = 0;
	while (tail < n - head && text.at(-1 - tail) === seeded.at(-1 - tail)) tail++;
	return head + tail;
}

export function codeSpans(text: string): { code: boolean; text: string }[] {
	return text
		.split('`')
		.map((t, i) => ({ code: i % 2 === 1, text: t }))
		.filter((s) => s.text);
}

/** The titles onboarding can choose. */
export function welcomeTitles(handle: string): string[] {
	const base = `Welcome, @${handle}!`;
	return [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `${base} · ${n}`)];
}

export function walkEnd(body: string): number | null {
	const lines = itemsOf(body).flatMap((it) => (it ? [it.line] : []));
	return lines.length ? Math.max(...lines) : null;
}

export function listHolding(blocks: Block[], line: number): number {
	const holds = (items: ListItem[]): boolean =>
		items.some((it) => it.line === line || holds(it.children));
	return blocks.findIndex((b) => b.kind === 'list' && holds(b.items));
}

export interface TourSurface {
	/** Tick `item`'s box on note `id` by the surface's checkbox write. */
	tick(id: string, item: Todo): void;
	/** Whether an editor has note `id` open. A write now could be lost when it commits. */
	busy(id: string): boolean;
	/** Bring note `id` on screen for a replay. */
	show?(id: string): void;
}

class Tour {
	#surface = $state.raw<TourSurface | null>(null);
	#replaying = $state(false);
	#started = false;
	/** Items the user did on this walk. */
	#acted = new SvelteSet<number>();
	/** Acted items whose tick the walk has sent, or found ticked already. */
	#paid = new SvelteSet<number>();
	/** An item in this set stays done even if the user then unticks its box. */
	#seen = new SvelteSet<number>();
	#before = $state<ReadonlySet<string>>(new Set());
	/** True when the walk's final tick was the user's. */
	#open = false;
	finished = $state<string | null>(null);

	attach(surface: TourSurface): () => void {
		this.#surface = surface;
		return () => {
			if (this.#surface === surface) this.#surface = null;
		};
	}

	/** False until `color.heard`, so the walk never shows briefly from a stale
	    cache. */
	get on(): boolean {
		return (
			color.heard &&
			color.hue !== null &&
			(!color.toured || this.#replaying) &&
			remembered() !== null
		);
	}

	get welcome(): Note | undefined {
		const handle = remembered()?.handle;
		if (!handle) return undefined;
		for (const t of welcomeTitles(handle)) {
			const n = notes.byTitle(t);
			if (n) return n;
		}
		return undefined;
	}

	get running(): boolean {
		return this.on && this.#surface !== null && this.welcome !== undefined;
	}

	get steps(): number {
		return this.#surface ? SEEDED.length : 0;
	}

	#items = $derived(itemsOf(this.welcome?.body ?? ''));

	get items(): (Todo | null)[] {
		return this.#items;
	}

	/** A replay walks again over boxes ticked before it. */
	#done(i: number): boolean {
		const it = this.#items[i];
		if (!it || this.#seen.has(i)) return true;
		return it.done && (!this.#replaying || this.#paid.has(i));
	}

	get next(): number | null {
		if (!this.running) return null;
		for (let i = 0; i < this.steps; i++) if (!this.#done(i)) return i;
		return null;
	}

	/** A link in the welcome note, newer than the walk, to another of the user's notes. */
	get linked(): string | null {
		const w = this.welcome;
		return w ? this.#newLink(w.id, w.body) : null;
	}

	#newLink(id: string, body: string): string | null {
		for (const t of wikilinkTitles(body)) {
			const n = !this.#before.has(t.toLowerCase()) && notes.byTitle(t);
			if (n && n.id !== id) return t;
		}
		return null;
	}

	/** Don't call it from a derived read; it can end the walk. */
	#begin(): boolean {
		if (this.#started) return true;
		const w = this.welcome;
		if (!this.running || !w) return false;
		if (this.#items.slice(1).includes(null)) {
			this.end();
			return false;
		}
		this.#before = new Set(wikilinkTitles(w.body).map((t) => t.toLowerCase()));
		this.#started = true;
		return true;
	}

	/** Counts once per walk, so a box the user unticks stays unticked. */
	did(i: number) {
		if (!this.running || i >= this.steps || this.#acted.has(i) || !this.#begin()) return;
		this.#acted.add(i);
	}

	/** The user committed `body` to note `id` on this device. A synced body
	    reaches every tab, and if two tabs tick one box, the ticks can merge into
	    `[xx]`. */
	edited(id: string, body: string) {
		if (!this.running || id !== this.welcome?.id || !this.#begin()) return;
		this.did(EDIT);
		if (this.#newLink(id, body) !== null) this.did(LINK);
	}

	settle() {
		const w = this.welcome;
		const s = this.#surface;
		if (!w || !s || !this.running || !this.#begin()) return;
		const owed = [...this.#acted].filter((i) => !this.#paid.has(i)).sort((a, b) => a - b);
		if (owed.length && !s.busy(w.id)) {
			for (const i of owed) {
				const it = this.#items[i];
				if (it && !it.done) s.tick(w.id, it);
				this.#paid.add(i);
			}
		}
		for (const i of this.#paid) {
			const it = this.#items[i];
			if ((!it || it.done) && !this.#seen.has(i)) this.#seen.add(i);
		}
		if (this.next !== null) this.#open = true;
		else if ([...this.#acted].every((i) => this.#seen.has(i))) {
			if (this.#open) this.finished = w.id;
			this.end();
		}
	}

	end() {
		this.#replaying = false;
		this.#started = false;
		this.#acted.clear();
		this.#paid.clear();
		this.#seen.clear();
		this.#open = false;
		if (!color.toured) void color.finishTour().catch(dropRejection('tour flag; it shows again'));
	}

	replay() {
		const w = this.welcome;
		if (!w) return;
		this.#acted.clear();
		this.#paid.clear();
		this.#seen.clear();
		this.#started = false;
		this.finished = null;
		this.#replaying = true;
		this.#surface?.show?.(w.id);
	}
}

export const tour = new Tour();
