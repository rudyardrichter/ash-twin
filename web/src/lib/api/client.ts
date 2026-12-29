// In dev, vite proxies /api to the local server; in production the same binary
// serves both.

import { CACHED_HEADER } from '$lib/app/corpus-cache';
import { expired } from '$lib/auth/session.svelte';
import { anyListed, listed } from '$lib/notes/listed';
import type {
	Delta,
	Listing,
	Neighbors,
	NewNote,
	Note,
	NoteMeta,
	NotePatch,
	NotesSource,
	Person,
	TitlesAnswer
} from '$lib/notes/types';

import { follow } from './feed';
import {
	parseDelta,
	parseListing,
	parsePulled,
	parseRows,
	parseSaid,
	parseStored,
	type Said
} from './parse';

/** A 409 of an encrypted note's log, or of an encrypted image, has `key` or
    `seq` in `said`. */
export class ApiError extends Error {
	constructor(
		public status: number,
		message: string,
		public said: Said = {}
	) {
		super(message);
	}
}

/** This device can't decrypt the note's row, or the row doesn't parse.
    Only a row that parses shows that the server has the note. */
export class Unreadable extends Error {
	constructor(
		public id: string,
		public parsed = true
	) {
		super('this device cannot read the note');
	}
}

/** `head` is base64. A field that only the device sets, such as `refused`, must
    not be here; a server could then set it. */
export type WireNote = Omit<Note, 'refused' | 'images'> & { head?: string };

/** No network, or no answer within the request's timeout. */
export class Unanswered extends Error {}

export class Malformed extends Error {}

function parsed<T>(value: T | null): T {
	if (value === null) throw new Malformed('the answer of the server does not parse');
	return value;
}

export async function refusal(res: Response): Promise<ApiError> {
	const said = parseSaid(await res.json().catch(() => null)) ?? {};
	return new ApiError(res.status, said.error ?? res.statusText, said);
}

async function send(path: string, init?: RequestInit): Promise<Response> {
	const res = await fetch(path, {
		...init,
		headers: init?.body ? { 'content-type': 'application/json' } : undefined
	}).catch((err: unknown) => {
		throw new Unanswered(err instanceof Error ? err.message : String(err), { cause: err });
	});
	if (!res.ok) {
		if (res.status === 401) expired();
		throw await refusal(res);
	}
	return res;
}

async function request(path: string, init?: RequestInit): Promise<unknown> {
	return (await send(path, init)).json();
}

/** Long enough for a full-log replay; a stalled request must not block every
    other offline save. */
const STATE_MS = 20_000;

/** The note's doc at log seq `seq`, or the current doc for null, as one Yjs
    update. */
export async function noteState(id: string, seq: number | null): Promise<Uint8Array> {
	const query = seq === null ? '' : `?seq=${seq}`;
	const res = await send(`/api/notes/${encodeURIComponent(id)}/state${query}`, {
		signal: AbortSignal.timeout(STATE_MS)
	});
	return new Uint8Array(await res.arrayBuffer());
}

/** The store runs one fetch at a time, so a hung pull would block every refresh. */
const DELTA_MS = 10_000;

function repeated(key: string, values: string[]): URLSearchParams {
	return new URLSearchParams(values.map((v) => [key, v]));
}

/** The store takes a plain row as sent, with no head to decrypt and no id to check. */
const plain = (row: WireNote): boolean => row.encrypted !== true && !listed(row.id);

/** Every row that reaches the store goes through here. A static import of
    `./rows` would put the keys code in the first chunk of every page. */
async function rows(
	answer: unknown[]
): Promise<Pick<Listing, 'notes' | 'unreadable' | 'malformed'>> {
	const { rows: wire, refused } = parseRows(answer);
	const malformed = refused.length > 0 ? { malformed: refused } : {};
	const asSent = anyListed() ? wire.every(plain) : !wire.some((r) => r.encrypted === true);
	if (asSent) return { notes: wire, unreadable: refused, ...malformed };
	const taken = await (await import('./rows')).take(wire);
	const unreadable = [...refused, ...(taken.unreadable ?? [])];
	return { notes: taken.notes, unreadable, ...malformed };
}

async function row(answer: unknown): Promise<Note> {
	const { notes, unreadable = [], malformed = [] } = await rows([answer]);
	const [note] = notes;
	if (note) return note;
	const [id] = unreadable;
	throw id === undefined
		? new Malformed('the row of the server does not parse')
		: new Unreadable(id, !malformed.includes(id));
}

/** For a row that the store has and must check again. */
export const retake = row;

/** Drain the empty 204 body. An unread stream logs a spurious network abort
    in Chromium. */
async function sendForNothing(path: string, init: RequestInit): Promise<void> {
	await (await send(path, init)).arrayBuffer();
}

async function remove(path: string): Promise<void> {
	await sendForNothing(path, { method: 'DELETE' });
}

export function createApiSource(): NotesSource {
	return {
		async list(): Promise<Listing> {
			const res = await send('/api/notes');
			const cached = res.headers.has(CACHED_HEADER);
			const { notes, cursor } = parsed(parseListing(await res.json()));
			return { ...(await rows(notes)), cached, cursor };
		},

		async delta(since: number): Promise<Delta> {
			const answer = await request(`/api/notes?since=${since}`, {
				signal: AbortSignal.timeout(DELTA_MS)
			});
			const { notes, tombstones, cursor } = parsed(parseDelta(answer));
			return { tombstones, cursor, ...(await rows(notes)) };
		},

		follow,

		async get(id: string): Promise<Note> {
			return row(await request(`/api/notes/${encodeURIComponent(id)}`));
		},

		async create(input: NewNote): Promise<Note> {
			return row(await request('/api/notes', { method: 'POST', body: JSON.stringify(input) }));
		},

		async update(id: string, patch: NotePatch): Promise<Note> {
			return row(
				await request(`/api/notes/${encodeURIComponent(id)}`, {
					method: 'PUT',
					body: JSON.stringify(patch)
				})
			);
		},

		delete(id: string, ifEmpty = false): Promise<void> {
			return remove(`/api/notes/${encodeURIComponent(id)}${ifEmpty ? '?if_empty=true' : ''}`);
		},

		neighbors(): Promise<Neighbors> {
			return request('/api/neighbors') as Promise<Neighbors>;
		},

		async discover(id: string, from: string): Promise<Note> {
			return row(
				await request(`/api/notes/${encodeURIComponent(id)}/discover`, {
					method: 'POST',
					body: JSON.stringify({ from })
				})
			);
		},

		async discoverTitle(title: string): Promise<Note> {
			return row(
				await request('/api/notes/discover', {
					method: 'POST',
					body: JSON.stringify({ title })
				})
			);
		},

		titles(titles: string[]): Promise<TitlesAnswer> {
			return request(`/api/titles?${repeated('t', titles)}`) as Promise<TitlesAnswer>;
		},

		async people(ids: string[]): Promise<Person[]> {
			const answer = await request(`/api/people?${repeated('id', ids)}`);
			return (answer as { people: Person[] }).people;
		}
	};
}

export function noteMeta(id: string): Promise<NoteMeta> {
	return request(`/api/notes/${encodeURIComponent(id)}/meta`) as Promise<NoteMeta>;
}

/** `shared` is a private note that at least one person its owner chose can read. */
export type ReadersState = 'public' | 'private' | 'shared';

/** `people` is everyone the owner chose, also while the state keeps them out. */
export interface Readers {
	state: ReadersState;
	people: Person[];
}

/** Only the note's owner gets an answer. */
export function readers(id: string): Promise<Readers> {
	return request(`/api/notes/${encodeURIComponent(id)}/readers`) as Promise<Readers>;
}

/** `people` is the whole list, by handle, and the server only takes it with
    `'shared'`. Without it the list is unchanged. */
export async function setReaders(
	id: string,
	state: ReadersState,
	people?: string[]
): Promise<Readers & { note: Note }> {
	const answer = await request(`/api/notes/${encodeURIComponent(id)}/readers`, {
		method: 'PUT',
		body: JSON.stringify({ state, people })
	});
	const { note, ...rest } = answer as Readers & { note: unknown };
	return { ...rest, note: await row(note) };
}

/** One row of an encrypted note's log. `tag` and `blob` are base64, and
    `through` is null for an update. */
export interface LogEntry {
	seq: number;
	tag: string;
	through: number | null;
	blob: string;
}

/** `reset` means the log isn't the one that the cursor is from. */
export type Pulled = { seq: number; entries: LogEntry[] } | { reset: true };

export type LogPost = (
	{ blob: string; edit: boolean } | { through: number; head: string; blob: string }
) & { create?: true };

export interface Stored {
	seq: number;
	tag: string;
}

const PULL_MS = 30_000;
/** A snapshot post at the server's size limits is about 16 MiB of base64, and a slow
    link needs the time. */
const POST_MS = 120_000;

const logPath = (id: string) => `/api/notes/${encodeURIComponent(id)}/encrypted`;

/** `res.json()` throws when the timeout or a dropped link ends the body read. That's
    Unanswered, not a fault of the request. */
async function answered(path: string, init: RequestInit): Promise<unknown> {
	const res = await send(path, init);
	try {
		return await res.json();
	} catch (err) {
		throw new Unanswered(err instanceof Error ? err.message : String(err), { cause: err });
	}
}

/** The entries after `after`, which is -1 for the whole log. `tag` is the tag
    of the entry at `after`. */
export async function pullLog(id: string, after: number, tag: string | null): Promise<Pulled> {
	const query = new URLSearchParams({ after: String(after) });
	if (tag !== null) query.set('tag', tag);
	const signal = AbortSignal.timeout(PULL_MS);
	return parsed(parsePulled(await answered(`${logPath(id)}?${query}`, { signal })));
}

export async function postLog(id: string, post: LogPost): Promise<Stored> {
	const init = { method: 'POST', body: JSON.stringify(post), signal: AbortSignal.timeout(POST_MS) };
	return parsed(parseStored(await answered(logPath(id), init)));
}

/** Only deletes an encrypted note while `seq` is its last. Otherwise the server
    returns 409 with the last `seq`. */
export function deleteAt(id: string, seq: number): Promise<void> {
	return remove(`/api/notes/${encodeURIComponent(id)}?if_seq=${seq}`);
}

const REPORT_MS = 20_000;

export async function sendReport(message: string, details: object): Promise<void> {
	const init = {
		method: 'POST',
		body: JSON.stringify({ message, details }),
		signal: AbortSignal.timeout(REPORT_MS)
	};
	await sendForNothing('/api/reports', init);
}

/** `hue` is null until the user onboards. `pins` doesn't require onboarding. */
export interface UserPrefs {
	hue: number | null;
	toured: boolean;
	pins: string[];
}

export function getPrefs(): Promise<UserPrefs> {
	return request('/api/me/prefs') as Promise<UserPrefs>;
}

export function putPrefs(patch: {
	hue?: number;
	toured?: true;
	pins?: string[];
}): Promise<UserPrefs> {
	const init = { method: 'PUT', body: JSON.stringify(patch) };
	return request('/api/me/prefs', init) as Promise<UserPrefs>;
}

/** Writes the welcome note and the user's first hue. A user who already
    onboarded keeps their hue, and `welcome` is null. */
export function onboard(hue: number): Promise<UserPrefs & { welcome: string | null }> {
	const init = { method: 'POST', body: JSON.stringify({ hue }) };
	return request('/api/me/onboard', init) as Promise<UserPrefs & { welcome: string | null }>;
}
