import { color, defaultHue, hueHex } from '$lib/app/color.svelte';
import { type Known, remembered } from '$lib/auth/remembered';
import { UNOWNED } from '$lib/nomai/paint';

import type { LinkState } from './links';
import { isOwn } from './query';
import { notes } from './store.svelte';
import type { Hit, Note, Person } from './types';

export interface Author {
	name: string;
	/** `#rrggbb`; the crest keeps its hue and sets the strength itself. */
	color: string;
}

/** Read once; every sign-in and sign-out reloads the page. */
let me: Known | null | undefined;

function myColor(): string {
	return color.hue === null ? UNOWNED : hueHex(color.hue);
}

/** A person who never onboarded still has a color, so a friend is never sage. */
export const colorOf = (p: Person) => hueHex(p.hue ?? defaultHue(p.handle));

/** The viewer's name must not wait on the hue. */
export function personOf(id: string | undefined): Author | null {
	if (id === undefined || id === notes.me) {
		if (me === undefined) me = remembered();
		return me ? { name: me.handle, color: myColor() } : null;
	}
	const p = notes.person(id);
	return p ? { name: p.handle, color: colorOf(p) } : null;
}

export function authorOf(note: Note): Author | null {
	return personOf(notes.owns(note) ? undefined : note.owner);
}

export function lastHand(note: Note): { by: Author | null; verb: 'edited' | 'created' } {
	if (note.updated_at === note.created_at) return { by: authorOf(note), verb: 'created' };
	return { by: personOf(note.updated_by), verb: 'edited' };
}

export function pageInk(page: Pick<Note, 'owner'>): string | null {
	if (notes.owns(page)) return null;
	const p = notes.person(page.owner!);
	return p ? colorOf(p) : null;
}

export function inkOf(state: LinkState): string | null {
	if (state.kind === 'dangling') return null;
	return pageInk(state.kind === 'stub' ? state.stub : state.note);
}

export const linkInk = (title: string): string | null => inkOf(notes.linkState(title));

/** A draft's label doesn't count as a title. */
export function ownersShown(
	rows: readonly Pick<Note, 'id' | 'title' | 'owner' | 'titled'>[]
): Map<string, string> {
	const me = notes.me;
	const shown = new Map<string, string>();
	const titled = rows.filter((r) => r.titled !== false);
	const count = new Map<string, number>();
	for (const r of titled) if (!isOwn(r, me)) count.set(r.title.toLowerCase(), 0);
	if (count.size === 0) return shown;
	for (const r of titled) {
		const title = r.title.toLowerCase();
		const n = count.get(title);
		if (n !== undefined) count.set(title, n + 1);
	}
	for (const r of titled)
		if (r.owner !== undefined && !isOwn(r, me) && (count.get(r.title.toLowerCase()) ?? 0) > 1)
			shown.set(r.id, r.owner);
	return shown;
}

const named = new WeakMap<Hit, Hit>();

/** A row that doesn't show an owner is returned as it was, and a row that
    does gets the same copy with `by` from one call to the next, so a keyed
    list only draws the rows that changed. */
export function withOwners(hits: Hit[]): Hit[] {
	const twins = notes.twins();
	if (twins.size === 0) return hits;
	const at: number[] = [];
	hits.forEach((hit, i) => {
		if (twins.has(hit.id)) at.push(i);
	});
	const owners = ownersShown(at.map((i) => hits[i]!));
	if (owners.size === 0) return hits;
	const out = [...hits];
	for (const i of at) {
		const hit = hits[i]!;
		const by = owners.get(hit.id);
		if (by === undefined) continue;
		let copy = named.get(hit);
		if (copy?.by !== by) named.set(hit, (copy = { ...hit, by }));
		out[i] = copy;
	}
	return out;
}

/** The `user` field this client sets on the sync socket. The server writes
    its own stamp over it, and stamps again when the color changes. Another
    tab of this browser reads it unstamped. */
export function selfUser(): Author {
	if (me === undefined) me = remembered();
	return { name: me?.handle ?? '', color: myColor() };
}
