// The row and answer types match the server's wire format: snake_case,
// RFC 3339 UTC timestamps, lowercase ULID ids. Fold state is pane state and
// never goes on a note.

export interface Note {
	id: string;
	/** The owner's user id. Absent on a note this client created that no
	    listing has returned yet, which can only be the viewer's. */
	owner?: string;
	title: string;
	body: string;
	tags: string[];
	created_at: string;
	updated_at: string;
	/** The user whose commit last changed the row. Absent on a note this client
	    created until it's edited here or a server row replaces it. */
	updated_by?: string;
	/** False for a draft, a note whose `title` is a label from its first line
	    that no link resolves to. Absent means true. */
	titled?: boolean;
	/** The log seq `body` was mirrored from; null before the note has a doc.
	    Absent on a row this client made. */
	seq?: number | null;
	/** Only its owner and the people the owner chose can read it, and its title
	    is in the owner's namespace. Absent means false. */
	private?: boolean;
	/** Private, and someone the owner chose can read it. Absent means false. */
	shared?: boolean;
	/** The server stores the note as a log that it can't read, and `seq` is
	    that log's last seq. Also true on a `refused` row and on a note this
	    device minted encrypted. Absent means false. */
	encrypted?: boolean;
	/** Set with `encrypted` on a row the server reports as plaintext, when the
	    device can't confirm that. Its title, text and tags are the server's,
	    and the device sends nothing of the note. */
	refused?: Refusal;
	/** The seq of the snapshot whose head gave an encrypted row its title,
	    text and tags. */
	head_seq?: number;
	/** The proof that a device of the owner ended the note's encryption. */
	ended?: Ended;
	/** The image entries of the doc's `meta`: 32 hex digits of a name to its
	    encrypted value, in base64. No listing decrypts one. */
	images?: Record<string, string>;
}

/** `keys`: only because a read of the keys failed. The device checks the row
    again after a read that succeeds. */
export type Refusal = 'proof' | 'keys';

/** How each path that would send a note must send it. `waits`: the device
    sends nothing of the note. */
export type Form = 'plain' | 'encrypted' | 'waits';

/** `proof` is the bytes of `{by, sig}` in base64. */
export interface Ended {
	through: number;
	nonce: string;
	proof: string;
}

/** `edit` is a change made on this device now. `copy` is text or a row
    that exists somewhere already: a doc loaded from IndexedDB, websocket
    traffic, a server response. */
export type WriteKind = 'edit' | 'copy';

/** A page the viewer can't open. */
export interface Stub {
	id: string;
	title: string;
	owner: string;
	/** The notes the viewer can read that it links to; empty for a page only
	    linked from them. */
	to: string[];
}

export interface Person {
	id: string;
	handle: string;
	/** null until the person onboards. */
	hue: number | null;
}

/** GET /api/neighbors. */
export interface Neighbors {
	me: string;
	stubs: Stub[];
	people: Person[];
}

/** GET /api/notes/{id}/meta. */
export interface NoteMeta {
	/** Each person's edit sessions, summed. A pause over 30 minutes in one
	    person's writes starts a new session. */
	edits: number;
	/** The viewer's access row; null on the viewer's page. */
	found: {
		at: string;
		via: string;
		/** Null when the grant has no note, or one the viewer can't read. */
		from: { id: string; title: string } | null;
	} | null;
}

/** One result of GET /api/titles. */
export interface TitleMatch {
	id: string;
	title: string;
	owner: string;
	visible: boolean;
}

export interface TitlesAnswer {
	titles: TitleMatch[];
	people: Person[];
}

export interface NewNote {
	title: string;
	body?: string;
	tags?: string[];
	private?: boolean;
}

export interface NotePatch {
	title?: string;
	body?: string;
	tags?: string[];
}

/** A row has every field it draws, so drawing it doesn't read the corpus. */
export interface Hit {
	id: string;
	owner?: string;
	title: string;
	tags: string[];
	updated_at: string;
	snippet: string;
	draft: boolean;
	/** The owner's id, on a row that shows its owner. */
	by?: string;
}

export interface Listing {
	notes: Note[];
	/** The ids of the rows that this device can't decrypt or parse. Absent means none. */
	unreadable?: string[];
	/** The ids in `unreadable` whose rows don't parse. Such a row doesn't show
	    that the server has the note. */
	malformed?: string[];
	/** True when the listing is the service worker's offline copy, which can
	    predate any create or delete. */
	cached: boolean;
	/** The corpus-wide mirror seq the listing is complete as of. */
	cursor: number;
}

/** `tombstones` are the ids of notes deleted or made unreadable. */
export interface Delta {
	notes: Note[];
	unreadable?: string[];
	malformed?: string[];
	tombstones: string[];
	cursor: number;
}

/** $lib/api is the one implementation. */
export interface NotesSource {
	list(): Promise<Listing>;
	get(id: string): Promise<Note>;
	/** A title-only create of a held title returns the note that has it. */
	create(input: NewNote): Promise<Note>;
	update(id: string, patch: NotePatch): Promise<Note>;
	/** `ifEmpty`: the server only deletes a note with no title, body or tags, and
	    returns 409 otherwise. */
	delete(id: string, ifEmpty?: boolean): Promise<void>;
	neighbors(): Promise<Neighbors>;
	/** Opens `id` to the viewer through a resolved link between it and `from`.
	    404 when the viewer can't read `id` and no such link exists. */
	discover(id: string, from: string): Promise<Note>;
	/** The public note that has `title`, which the request opens to the viewer.
	    Creates nothing, and returns 404 for a title that no public note has. */
	discoverTitle(title: string): Promise<Note>;
	titles(titles: string[]): Promise<TitlesAnswer>;
	people(ids: string[]): Promise<Person[]>;
	delta(since: number): Promise<Delta>;
	/** Calls `moved` with the server's cursor on connecting and again each time
	    it advances, and `asked` each time an ask to the person changes or ends.
	    Returns a stop function. */
	follow(moved: (cursor: number) => void, asked?: () => void): () => void;
}
