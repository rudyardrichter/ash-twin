// markdown/src/flat.rs defines the encoding this file reads.

export type Kind =
	| 'document'
	| 'blockQuote'
	| 'list'
	| 'item'
	| 'paragraph'
	| 'heading'
	| 'thematicBreak'
	| 'codeBlock'
	| 'htmlBlock'
	| 'table'
	| 'tableHead'
	| 'tableRow'
	| 'tableCell'
	| 'footnoteDefinition'
	| 'linkDefinition'
	| 'text'
	| 'escape'
	| 'entity'
	| 'softBreak'
	| 'hardBreak'
	| 'code'
	| 'emphasis'
	| 'strong'
	| 'strikethrough'
	| 'link'
	| 'image'
	| 'wikiLink'
	| 'footnoteReference'
	| 'htmlInline';

/** Indexed by the encoding's kind code. */
const KINDS: readonly Kind[] = [
	'document',
	'blockQuote',
	'list',
	'item',
	'paragraph',
	'heading',
	'thematicBreak',
	'codeBlock',
	'htmlBlock',
	'table',
	'tableHead',
	'tableRow',
	'tableCell',
	'footnoteDefinition',
	'linkDefinition',
	'text',
	'escape',
	'entity',
	'softBreak',
	'hardBreak',
	'code',
	'emphasis',
	'strong',
	'strikethrough',
	'link',
	'image',
	'wikiLink',
	'footnoteReference',
	'htmlInline'
];

export type Align = 'none' | 'left' | 'center' | 'right';
const ALIGNS: readonly Align[] = ['none', 'left', 'center', 'right'];

export type LinkForm = 'inline' | 'reference' | 'autolink' | 'extended';
const FORMS: readonly LinkForm[] = ['inline', 'reference', 'autolink', 'extended'];

/** UTF-16 offsets into the parsed text, `to` exclusive. */
export interface Range {
	from: number;
	to: number;
}

/** `content` is where the leaf's text starts on the line. `virtualSpaces`
    counts the columns of a tab a container marker split. */
export interface Line {
	from: number;
	content: number;
	to: number;
	virtualSpaces: number;
}

export interface Task {
	done: boolean;
	/** The `[ ]` or `[x]`. */
	range: Range;
}

type Fields =
	| { kind: 'document' }
	| { kind: 'blockQuote' }
	| {
			kind: 'list';
			ordered: boolean;
			/** The first item's number; 0 for a bullet list. */
			start: number;
			/** `.` or `)`, or `-`, `+` or `*`. */
			marker: string;
			tight: boolean;
	  }
	| {
			kind: 'item';
			marker: Range;
			markerColumn: number;
			/** The column a line must reach to continue the item. */
			contentColumn: number;
			task: Task | null;
	  }
	| { kind: 'paragraph' }
	| { kind: 'heading'; level: number; setext: boolean }
	| { kind: 'thematicBreak' }
	| { kind: 'codeBlock'; fenced: boolean; info: string }
	| { kind: 'htmlBlock' }
	| { kind: 'table'; align: Align[] }
	| { kind: 'tableHead' }
	| { kind: 'tableRow' }
	| { kind: 'tableCell' }
	| {
			kind: 'footnoteDefinition';
			label: string;
			/** Null when nothing references it. */
			number: number | null;
			references: number;
	  }
	| { kind: 'linkDefinition'; label: string; destination: string; title: string | null }
	| { kind: 'text' }
	| { kind: 'escape' }
	| { kind: 'entity'; text: string }
	| { kind: 'softBreak' }
	| { kind: 'hardBreak' }
	| { kind: 'code'; text: string }
	| { kind: 'emphasis' }
	| { kind: 'strong' }
	| { kind: 'strikethrough' }
	| {
			kind: 'link';
			destination: string;
			/** Raw; in the definition for a reference link. */
			destinationRange: Range;
			title: string | null;
			form: LinkForm;
			/** The scheme is http, https or mailto, so the renderer draws an anchor. */
			allowed: boolean;
	  }
	| {
			kind: 'image';
			destination: string;
			destinationRange: Range;
			title: string | null;
			/** Nothing but the container prefix and whitespace shares its lines. */
			alone: boolean;
	  }
	| {
			kind: 'wikiLink';
			title: string;
			target: Range;
			alias: string | null;
			aliasRange: Range | null;
	  }
	| { kind: 'footnoteReference'; label: string; number: number; occurrence: number }
	| { kind: 'htmlInline'; text: string };

export type Node = Fields & { id: number; from: number; to: number };

export interface WikiLinkRef {
	id: number;
	title: string;
	target: Range;
	alias: string | null;
	aliasRange: Range | null;
}

const NONE = 0xffffffff;
const HEADER = 5;
/** kind, from, to, parent, after, first line, line count */
const COMMON = 7;

// The default drops a leading U+FEFF, such as the text of the entity `&#xFEFF;`.
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

export class Tree {
	readonly text: string;
	/** The node count. Nodes are numbered in pre-order, from the document at 0. */
	readonly size: number;
	readonly #w: Uint32Array;
	readonly #bytes: Uint8Array;
	readonly #records: number;
	readonly #lines: number;
	readonly #strings: number;

	/** `buffer` must be a copy of a parse's encoding that nothing else changes. */
	constructor(buffer: ArrayBuffer, text: string) {
		const w = new Uint32Array(buffer);
		const [format, n, r, l] = [w[0], w[1], w[2], w[3]];
		if (format !== 1 || n == null || r == null || l == null) {
			throw new Error(`markdown: unknown encoding format ${format}`);
		}
		this.text = text;
		this.size = n;
		this.#w = w;
		this.#bytes = new Uint8Array(buffer);
		this.#records = HEADER + n;
		this.#lines = this.#records + r;
		this.#strings = 4 * (this.#lines + 4 * l);
	}

	kind(n: number): Kind {
		return KINDS[this.#at(n, 0)] ?? 'text';
	}
	from(n: number): number {
		return this.#at(n, 1);
	}
	to(n: number): number {
		return this.#at(n, 2);
	}
	/** -1 for the document. */
	parent(n: number): number {
		const p = this.#at(n, 3);
		return p === NONE ? -1 : p;
	}
	/** One past the last node of `n`'s subtree. */
	after(n: number): number {
		return this.#at(n, 4);
	}
	/** -1 when `n` has none. */
	firstChild(n: number): number {
		return this.after(n) > n + 1 ? n + 1 : -1;
	}
	/** -1 when `n` is its parent's last child. */
	nextSibling(n: number): number {
		const p = this.parent(n);
		const next = this.after(n);
		return p >= 0 && next < this.after(p) ? next : -1;
	}
	children(n: number): number[] {
		const out = [];
		for (let c = this.firstChild(n); c >= 0; c = this.nextSibling(c)) out.push(c);
		return out;
	}

	/** A leaf block's lines; empty for any other node. */
	lines(n: number): Line[] {
		const first = this.#at(n, 5);
		const count = this.#at(n, 6);
		const out = [];
		for (let i = first; i < first + count; i++) {
			const at = this.#lines + 4 * i;
			out.push({
				from: this.#word(at),
				content: this.#word(at + 1),
				to: this.#word(at + 2),
				virtualSpaces: this.#word(at + 3)
			});
		}
		return out;
	}

	node(n: number): Node {
		const base = { id: n, from: this.from(n), to: this.to(n) };
		const f = (k: number) => this.#at(n, COMMON + k);
		const s = (k: number) => this.#string(n, COMMON + k);
		const range = (k: number): Range => ({ from: f(k), to: f(k + 1) });
		const kind = this.kind(n);
		switch (kind) {
			case 'list':
				return {
					...base,
					kind,
					ordered: (f(0) & 1) !== 0,
					tight: (f(0) & 2) !== 0,
					start: f(1),
					marker: String.fromCharCode(f(2))
				};
			case 'item': {
				const task = f(4);
				return {
					...base,
					kind,
					marker: range(0),
					markerColumn: f(2),
					contentColumn: f(3),
					task: task === 0 ? null : { done: task === 2, range: range(5) }
				};
			}
			case 'heading':
				return { ...base, kind, level: f(0), setext: f(1) !== 0 };
			case 'codeBlock':
				return { ...base, kind, fenced: f(0) !== 0, info: s(1) ?? '' };
			case 'table': {
				const align: Align[] = [];
				for (let i = 0; i < f(0); i++) align.push(ALIGNS[f(1 + i)] ?? 'none');
				return { ...base, kind, align };
			}
			case 'footnoteDefinition':
				return { ...base, kind, label: s(0) ?? '', number: f(2) || null, references: f(3) };
			case 'linkDefinition':
				return { ...base, kind, label: s(0) ?? '', destination: s(2) ?? '', title: s(4) };
			case 'entity':
			case 'code':
			case 'htmlInline':
				return { ...base, kind, text: s(0) ?? '' };
			case 'link':
				return {
					...base,
					kind,
					destination: s(0) ?? '',
					destinationRange: range(2),
					title: s(4),
					form: FORMS[f(6)] ?? 'inline',
					allowed: f(7) !== 0
				};
			case 'image':
				return {
					...base,
					kind,
					destination: s(0) ?? '',
					destinationRange: range(2),
					title: s(4),
					alone: f(6) !== 0
				};
			case 'wikiLink':
				return {
					...base,
					kind,
					title: s(0) ?? '',
					target: range(2),
					alias: s(4),
					aliasRange: f(6) === NONE ? null : range(6)
				};
			case 'footnoteReference':
				return { ...base, kind, label: s(0) ?? '', number: f(2), occurrence: f(3) };
			case 'document':
			case 'blockQuote':
			case 'paragraph':
			case 'thematicBreak':
			case 'htmlBlock':
			case 'tableHead':
			case 'tableRow':
			case 'tableCell':
			case 'text':
			case 'escape':
			case 'softBreak':
			case 'hardBreak':
			case 'emphasis':
			case 'strong':
			case 'strikethrough':
				return { ...base, kind };
		}
	}

	wikilinks(): WikiLinkRef[] {
		const out: WikiLinkRef[] = [];
		for (let n = 0; n < this.size;) {
			const kind = this.kind(n);
			if (kind === 'image') {
				n = this.after(n);
				continue;
			}
			if (kind === 'wikiLink') {
				const w = this.node(n);
				if (w.kind === 'wikiLink') {
					const { id, title, target, alias, aliasRange } = w;
					out.push({ id, title, target, alias, aliasRange });
				}
			}
			n++;
		}
		return out;
	}

	/** The innermost node whose range contains `offset`. An offset where two
	    siblings meet belongs to the later one, and one in a gap between
	    children to their parent. */
	nodeAt(offset: number): number {
		let at = 0;
		descend: for (;;) {
			const children = this.children(at);
			for (let i = children.length - 1; i >= 0; i--) {
				const c = children[i] ?? 0;
				const from = this.from(c);
				if (from <= offset && offset < Math.max(this.to(c), from + 1)) {
					at = c;
					continue descend;
				}
			}
			return at;
		}
	}

	plainText(n: number): string {
		let out = '';
		for (let i = n; i < this.after(n); i++) {
			const kind = this.kind(i);
			if (kind === 'text') out += this.text.slice(this.from(i), this.to(i));
			else if (kind === 'escape') out += this.text.slice(this.from(i) + 1, this.to(i));
			else if (kind === 'softBreak' || kind === 'hardBreak') out += ' ';
			else if (kind === 'entity' || kind === 'code' || kind === 'htmlInline') {
				out += this.#string(i, COMMON) ?? '';
			} else if (kind === 'footnoteReference') out += String(this.#at(i, COMMON + 2));
			else if (kind === 'wikiLink') {
				out += this.#string(i, COMMON + 4) ?? this.#string(i, COMMON) ?? '';
			}
		}
		return out;
	}

	#at(n: number, k: number): number {
		return this.#word(this.#records + this.#word(HEADER + n) + k);
	}
	#word(i: number): number {
		return this.#w[i] ?? 0;
	}
	#string(n: number, k: number): string | null {
		const off = this.#at(n, k);
		if (off === NONE) return null;
		const at = this.#strings + off;
		return utf8.decode(this.#bytes.subarray(at, at + this.#at(n, k + 1)));
	}
}
