// While the bar is open the query string is the whole filter.

import { isSpace, tagRun } from '$lib/notes/query';
import { isTagName, TAG_NAME } from '$lib/notes/tags';

const PARTIAL = new RegExp(`^tag:((?:${TAG_NAME})?)$`, 'u');

class MobileSearch {
	open = $state(false);
	q = $state('');
	/** The input's caret, mirrored from the DOM. */
	caret = $state(0);
	/** The caret for the input to take after a chip write. Setting it on every
	    change would put each typed character before the last one. */
	pending = $state<number | null>(null);

	/** The `tag:` term the caret is in, when only tag terms come before it. Its
	    name is the whole token, since a tap replaces the whole token. */
	#typing = $derived.by(() => {
		const caret = Math.min(this.caret, this.q.length);
		let start = caret;
		while (start > 0 && !isSpace(this.q[start - 1]!)) start--;
		let end = caret;
		while (end < this.q.length && !isSpace(this.q[end]!)) end++;
		const m = PARTIAL.exec(this.q.slice(start, end));
		const before = this.q.slice(0, start);
		const { tags, end: parsed } = tagRun(before);
		if (m === null || parsed !== before.length) return null;
		return { name: m[1], start, end, at: tags.length + 1 };
	});

	/** '' under a bare `tag:`; null when no term is being typed. */
	get partial(): string | null {
		return this.#typing?.name ?? null;
	}

	/** A chip lights from this, so a lit chip always filters. */
	runTags = $derived(tagRun(this.q).tags);

	/** Case folding is only for this filter; terms match byte-exact. */
	searchChips(tags: string[]): string[] {
		const p = this.partial?.toLowerCase();
		return tags.filter((t) => isTagName(t) && (p === undefined || t.toLowerCase().includes(p)));
	}

	/** `seed` is the list's `?f` filter. A seed that isn't a tag name is
	    ignored; the URL keeps it for when search closes. */
	show(seed?: string | null) {
		this.open = true;
		if (seed && isTagName(seed)) this.#rewrite([seed], '', 1);
	}

	query(q: string) {
		this.open = true;
		this.q = q;
		this.caret = this.pending = q.length;
	}

	hide() {
		this.open = false;
		this.q = '';
		this.caret = 0;
		this.pending = null;
	}

	tapTag(name: string) {
		if (this.partial === null) this.toggleTag(name);
		else this.completeTag(name);
	}

	completeTag(name: string) {
		const typing = this.#typing;
		if (typing === null) return;
		const spliced = this.q.slice(0, typing.start) + `tag:${name} ` + this.q.slice(typing.end);
		const { tags, end } = tagRun(spliced);
		this.#rewrite(tags, spliced.slice(end), typing.at);
	}

	toggleTag(name: string) {
		const { tags, end } = tagRun(this.q);
		const tail = this.q.slice(end);
		const at = tags.indexOf(name);
		if (at === -1) this.#rewrite([...tags, name], tail, tags.length + 1);
		else
			this.#rewrite(
				tags.filter((t) => t !== name),
				tail,
				at
			);
	}

	/** Rebuild the run single-spaced, caret past the separator after term `at`.
	    The caret must not end against a term, or the rail would filter to it. */
	#rewrite(tags: string[], tail: string, at: number) {
		const terms: string[] = [];
		let stop = at;
		tags.forEach((t, i) => {
			if (tags.indexOf(t) !== i) {
				if (i < at) stop--;
				return;
			}
			terms.push(`tag:${t}`);
		});
		// after removing the first term, the caret goes past the new first one
		if (terms.length > 0) stop = Math.max(stop, 1);
		const run = terms.join(' ');
		this.q =
			run +
			(run && tail ? ' ' : '') +
			tail +
			(stop === terms.length && stop > 0 && !tail ? ' ' : '');
		this.caret = stop === 0 ? 0 : terms.slice(0, stop).join(' ').length + 1;
		this.pending = this.caret;
	}
}

export const search = new MobileSearch();
