/**
 * A model search over the rules that the app runs. What a device does comes
 * from the `Rules` object that the caller gives. `check` has its own helpers
 * and calls nothing of `rules.ts`, so it can't share a bug with a rule.
 */

import {
	AGE_SECONDS,
	type Device,
	type RecordFacts,
	type Rules,
	type Seen,
	type SeriesRecord
} from '../rules';

export type Fault =
	| 'none'
	| 'bug'
	| 'partial'
	| 'link'
	| 'linkonly'
	| 'script'
	| 'forge'
	| 'repeat'
	| 'pbug'
	| 'pwrap'
	| 'drift'
	| 'cycle';

/** A control takes one rule out, and the search must find a fault. */
export type Flaw =
	| ''
	| 'noskip'
	| 'noblame'
	| 'noback'
	| 'anysigner'
	| 'anyversion'
	| 'nocurrent'
	| 'lastrecord'
	| 'norepair'
	| 'nolink'
	| 'gonebars'
	| 'writefirst'
	| 'makersent'
	| 'askwraps';

export interface Sizes {
	devices: number;
	records: number;
	listVersions: number;
	notes?: number;
	slack?: number;
	/** How many passkeys the list has in all. With 2, a device adds one. */
	passkeys?: number;
}

const ALL_DEVICES = ['D1', 'D2', 'D3'] as const;
export type Dev = (typeof ALL_DEVICES)[number];
type Status = 'none' | 'setup' | 'removed' | 'wiped';
type RecWhy = 'first' | 'removal' | 'age' | 'cannot' | 'forged';
type FaultState = null | 'used' | 'fixed' | readonly [name: Fault, device?: Dev];

export interface Rec {
	readonly id: number;
	/** The id of the first record with this record's key id: `id`, but for a record
	    that the server shows to repeat a key id. */
	readonly key: number;
	readonly frm: number;
	/** The recipients for which a wrap of this key opens. */
	readonly good: readonly string[];
	/** Whether the record's link opens. */
	readonly link: boolean;
	readonly lv: number;
	readonly by: string;
	readonly why: RecWhy;
}

export interface Note {
	readonly key: number;
	readonly gone: readonly string[];
	readonly writer: Dev;
	/** The passkeys and the code of the list when the device wrote it. */
	readonly there: readonly string[];
}

type PerDevice<T> = Readonly<Record<Dev, T>>;

export interface State {
	readonly members: readonly string[];
	readonly joinv: Readonly<Record<string, number>>;
	readonly remv: Readonly<Record<string, number>>;
	readonly listv: number;
	readonly recs: readonly Rec[];
	readonly chain: readonly number[];
	readonly T: PerDevice<readonly number[]>;
	readonly root: PerDevice<readonly number[]>;
	readonly first: PerDevice<number>;
	readonly status: PerDevice<Status>;
	readonly notes: readonly Note[];
	readonly knows: Readonly<Record<string, readonly number[]>>;
	readonly fault: FaultState;
	readonly links: readonly (readonly [number, number])[];
}

/** The fields other than `name` and `next` are what the vectors need to make
    the step's request. */
export type Step = { name: string; next: State } & (
	| { kind: 'turn_on'; d: Dev }
	| { kind: 'fetch'; d: Dev }
	| { kind: 'make_key'; d: Dev; why: 'cannot' | 'age'; from: number }
	| { kind: 'add_wraps'; d: Dev; key: number; to: readonly string[] }
	| { kind: 'add_link'; d: Dev; from: number; to: number }
	| { kind: 'send_again'; d: Dev }
	| { kind: 'write'; d: Dev }
	| { kind: 'remove'; d: Dev; r: string; from: number }
	| { kind: 'add_passkey'; d: Dev; p: string }
	| { kind: 'ask'; d: Dev; x: Dev; keys: readonly number[] }
	| { kind: 'setup_from'; x: Dev; r: string; keys: readonly number[] }
	| { kind: 'fault' }
);

export interface Options {
	fault: Fault;
	sizes: Sizes;
	/** For a control, pass `WEAKER[flaw](rules)`. */
	rules: Rules;
	flaw?: Flaw;
	visit?: (state: State, steps: readonly Step[]) => void;
}

export interface Result {
	states: number;
	violation: string | null;
	trace: string[];
}

const kindOf = (r: string) =>
	r.startsWith('D') ? 'device' : r.startsWith('P') ? 'passkey' : 'code';
const isDevice = (r: string): r is Dev => r.startsWith('D');
const passkeysOf = (s: State) => Object.keys(s.joinv).filter((r) => kindOf(r) === 'passkey');
const union = <T extends string | number>(a: readonly T[], b: readonly T[]): T[] =>
	[...new Set([...a, ...b])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
const subset = <T>(a: readonly T[], b: readonly T[]) => a.every((x) => b.includes(x));
const sameSet = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && subset(a, b);
const per = <T>(value: (d: Dev) => T): Record<Dev, T> => ({
	D1: value('D1'),
	D2: value('D2'),
	D3: value('D3')
});

export function keyOf(s: State): string {
	const dict = (o: Readonly<Record<string, number | readonly number[]>>) =>
		Object.keys(o)
			.sort()
			.map((k) => `${k}=${String(o[k])}`)
			.join(',');
	const each = <T>(o: PerDevice<T>) => ALL_DEVICES.map((d) => String(o[d])).join('/');
	return [
		s.members.join(''),
		dict(s.joinv),
		dict(s.remv),
		s.listv,
		s.recs
			.map((r) => `${r.key}:${r.frm}:${r.good.join('')}:${r.link ? 1 : 0}:${r.lv}:${r.by}:${r.why}`)
			.join(';'),
		s.chain.join(','),
		each(s.T),
		each(s.root),
		each(s.first),
		each(s.status),
		s.notes
			.map((n) => `${n.key}:${n.gone.join('')}:${n.writer}:${n.there.join('')}`)
			.sort()
			.join(';'),
		dict(s.knows),
		s.fault === null ? '' : String(s.fault),
		s.links
			.map(([a, b]) => `${a}>${b}`)
			.sort()
			.join(',')
	].join('|');
}

/** The check uses these. A step only uses them for what isn't up to a device: the
    `knows` of a removed recipient, which notes are left, and what a fault does. */
function model(devices: readonly Dev[], flaw: Flaw) {
	const rec = (s: State, i: number): Rec => s.recs[i - 1]!;
	const setup = (s: State) => devices.filter((d) => s.status[d] === 'setup');
	const faultName = (s: State) => (Array.isArray(s.fault) ? (s.fault[0] as Fault) : null);
	const faultDevice = (s: State) => (Array.isArray(s.fault) ? (s.fault[1] as Dev) : undefined);
	const persistent = (s: State) => ['pbug', 'pwrap', 'drift', 'cycle'].includes(faultName(s) ?? '');

	function wrapsWell(s: State, d: Dev): boolean {
		const name = faultName(s);
		if (name === null) return true;
		if (name === 'drift' || name === 'cycle') return false;
		return !((name === 'pbug' || name === 'pwrap') && faultDevice(s) === d);
	}

	function madeGood(s: State, d: Dev): string[] {
		const name = faultName(s);
		const others = s.members.filter((m) => kindOf(m) !== 'device');
		if (name === 'pbug' && faultDevice(s) === d) return [d];
		if (name === 'pwrap' && faultDevice(s) === d) {
			return s.members.filter((m) => kindOf(m) === 'device');
		}
		if (name === 'drift') return union([d], others);
		if (name === 'cycle') {
			const nxt = devices[(devices.indexOf(d) + 1) % devices.length];
			return s.members.filter((m) => m !== nxt);
		}
		return [...s.members];
	}

	function down(s: State, i: number): number[] {
		const r = rec(s, i);
		const out = s.links.filter(([a]) => a === i).map(([, b]) => b);
		if (r.link && r.frm) out.push(r.frm);
		return out;
	}

	function closure(s: State, T: readonly number[]): number[] {
		const seen = new Set(T);
		const todo = [...T];
		for (let i = todo.pop(); i !== undefined; i = todo.pop()) {
			for (const k of down(s, i)) {
				if (!seen.has(k)) {
					seen.add(k);
					todo.push(k);
				}
			}
		}
		return [...seen].sort((a, b) => a - b);
	}

	const lastRemovalSeen = (s: State, d: Dev) =>
		Math.max(0, ...Object.values(s.remv).filter((v) => v > s.first[d]));

	const current = (s: State, d: Dev, n: Rec) =>
		flaw === 'nocurrent' || n.lv >= lastRemovalSeen(s, d);

	function signedByDeviceOfList(s: State, d: Dev, n: Rec): boolean {
		if (flaw === 'anysigner') return true;
		if (kindOf(n.by) !== 'device' || (s.joinv[n.by] ?? 99) > n.lv) return false;
		const removed = s.remv[n.by];
		if (removed !== undefined && removed <= n.lv) return false;
		return flaw === 'anyversion' || s.first[d] <= n.lv;
	}

	function fix(s: State, who: string, T: readonly number[], firstOf: Dev): number[] {
		let has = closure(s, T);
		for (let grew = true; grew;) {
			grew = false;
			for (const i of s.chain) {
				const n = rec(s, i);
				if (!has.includes(i) && n.good.includes(who) && signedByDeviceOfList(s, firstOf, n)) {
					has = closure(s, [...has, i]);
					grew = true;
				}
			}
		}
		return has;
	}

	function accepted(s: State, d: Dev, n: Rec): boolean {
		if (n.why !== 'forged' && n.by === d) return true;
		return s.root[d].includes(n.id) || (n.good.includes(d) && signedByDeviceOfList(s, d, n));
	}

	const settled = (s: State, d: Dev) => sameSet(fix(s, d, s.T[d], d), s.T[d]);

	function encrypts(s: State, d: Dev): boolean {
		if (s.status[d] !== 'setup' || !settled(s, d)) return false;
		const n = rec(s, s.chain.at(-1)!);
		const first = rec(s, n.key);
		if (n !== first && flaw !== 'lastrecord') return false;
		return s.T[d].includes(first.id) && accepted(s, d, first) && current(s, d, n);
	}

	const latest = (s: State, d: Dev) => s.chain.findLast((i) => s.T[d].includes(i)) ?? 0;

	function skippedBy(s: State, i: number): readonly number[] {
		if (!s.chain.includes(i)) return [];
		const frm = rec(s, i).frm;
		const start = s.chain.includes(frm) ? s.chain.indexOf(frm) + 1 : 0;
		return s.chain.slice(start, s.chain.indexOf(i));
	}

	function wouldSkip(s: State, frm: number): readonly number[] {
		return s.chain.slice(s.chain.includes(frm) ? s.chain.indexOf(frm) + 1 : 0);
	}

	function bars(s: State, d: Dev, i: number): boolean {
		const r = rec(s, i);
		return (
			r.why === 'cannot' &&
			r.by !== d &&
			(flaw === 'gonebars' || s.members.includes(r.by)) &&
			skippedBy(s, i).some((j) => {
				const q = rec(s, j);
				return q.by === d || (q.why === 'cannot' && flaw !== 'noback');
			})
		);
	}

	function waits(s: State, d: Dev, frm: number): boolean {
		if (flaw === 'noblame') return false;
		return wouldSkip(s, frm).some((i) => bars(s, d, i));
	}

	function inListAt(s: State, r: string, lv: number): boolean {
		const removed = s.remv[r];
		return (s.joinv[r] ?? 99) <= lv && !(removed !== undefined && removed <= lv);
	}

	function cannotFrom(s: State, d: Dev): number {
		const newest = s.chain.at(-1)!;
		return s.T[d].includes(newest) ? newest : latest(s, d);
	}

	const opens = (s: State, r: string) =>
		closure(
			s,
			s.recs.filter((n) => n.good.includes(r)).map((n) => n.id)
		);

	/** The recipients for which the server has the wrap of the newest key that
	    `d` makes. The key's record has its maker's, until the fault is `fixed`.
	    A device whose wraps others don't open makes the same wrong bytes again. */
	function stored(s: State, d: Dev): readonly string[] {
		const n = rec(s, rec(s, s.chain.at(-1)!).key);
		if (!wrapsWell(s, d)) return s.members;
		if (n.by !== d || s.fault === 'fixed') return n.good;
		return union(
			n.good,
			s.members.filter((r) => s.joinv[r]! <= n.lv)
		);
	}

	function onlyReadable(s: State): Note[] {
		const others = s.members.filter((r) => kindOf(r) !== 'device');
		return s.notes.filter(
			(n) =>
				setup(s).some((d) => s.T[d].includes(n.key)) ||
				others.some((r) => opens(s, r).includes(n.key))
		);
	}

	return {
		rec,
		setup,
		faultName,
		faultDevice,
		persistent,
		wrapsWell,
		madeGood,
		closure,
		fix,
		settled,
		encrypts,
		latest,
		skippedBy,
		wouldSkip,
		bars,
		waits,
		inListAt,
		cannotFrom,
		opens,
		stored,
		onlyReadable
	};
}

/** `world` has every version, also those before the device's first; only the
    control `anyversion` reads them. */
interface View extends Device {
	world: readonly Seen[];
}

export const WEAKER: Readonly<Record<Exclude<Flaw, ''>, (r: Rules) => Rules>> = {
	nocurrent: (r) => ({ ...r, current: () => true }),
	lastrecord: (r) => ({ ...r, newest: (_r, d) => d.records.at(-1)?.record }),
	anysigner: (r) => ({ ...r, signedByDevice: () => true }),
	anyversion: (r) => ({
		...r,
		signedByDevice: (_r, d, record) =>
			(d as View).world
				.find((v) => v.version.version === record.list)
				?.version.recipients.some((x) => x.id === record.by && x.kind === 'device') ?? false
	}),
	noblame: (r) => ({ ...r, waits: () => null }),
	noback: (r) => ({
		...r,
		bars: (rr, d, record) =>
			record.why === 'cannot' &&
			!d.ids.includes(record.by) &&
			rr.isDevice(rr, d, record.by) &&
			rr.skips(rr, d, record).some((s) => d.ids.includes(s.record.by))
	}),
	gonebars: (r) => ({
		...r,
		bars: (rr, d, record) =>
			record.why === 'cannot' &&
			!d.ids.includes(record.by) &&
			rr.skips(rr, d, record).some((s) => d.ids.includes(s.record.by) || s.record.why === 'cannot')
	}),
	noskip: (r) => ({
		...r,
		next: (rr, d) => {
			const next = r.next(rr, d);
			return next && 'make' in next && next.make === 'cannot' ? null : next;
		}
	}),
	norepair: (r) => ({ ...r, wrapsToAdd: () => [] }),
	nolink: (r) => ({ ...r, linksToAdd: () => [] }),
	writefirst: (r) => ({ ...r, canSend: (rr, d) => rr.encrypts(rr, d) !== null }),
	makersent: (r) => ({
		...r,
		canSend: (rr, d) => {
			const key = rr.encrypts(rr, d);
			return key !== null && (d.made.includes(key) || r.canSend(rr, d));
		}
	}),
	askwraps: (r) => ({
		...r,
		answer: (rr, d, recipients) => {
			const key = rr.encrypts(rr, d);
			if (key === null) return null;
			const reach = rr.reached(rr, d, key);
			const keys = [key, ...[...rr.keys(rr, d).keys()].filter((k) => !reach.has(k))];
			return { links: [], wraps: recipients.flatMap((to) => keys.map((k) => ({ key: k, to }))) };
		}
	})
};

export function run(o: Options): Result {
	const devices = ALL_DEVICES.slice(0, o.sizes.devices);
	const maxRecs = o.sizes.records;
	const hard = maxRecs + (o.sizes.slack ?? 6);
	const maxNotes = o.sizes.notes ?? 1;
	const maxList = o.sizes.listVersions;
	const maxPasskeys = o.sizes.passkeys ?? 1;
	const FAULT = o.fault;
	const flaw = o.flaw ?? '';
	const m = model(devices, flaw);

	// The search calls `keys` many times for one device in one state.
	const kept = new WeakMap<Device, ReturnType<Rules['keys']>>();
	const r: Rules = {
		...o.rules,
		keys: (rr, d) => {
			const had = kept.get(d);
			if (had) return had;
			const has = o.rules.keys(rr, d);
			kept.set(d, has);
			return has;
		}
	};

	const worlds = new Map<string, Seen[]>();
	function world(s: State): Seen[] {
		const key = `${JSON.stringify(s.joinv)}${JSON.stringify(s.remv)}${s.listv}`;
		let versions = worlds.get(key);
		if (!versions) {
			versions = Array.from({ length: s.listv }, (_, i) => ({
				hash: `v${i + 1}`,
				version: {
					version: i + 1,
					recipients: [...ALL_DEVICES, ...passkeysOf(s), 'C']
						.filter((x) => m.inListAt(s, x, i + 1))
						.map((x) => ({ id: x, kind: kindOf(x), label: x })),
					passkeys: [{ id: 'P' }]
				}
			}));
			worlds.set(key, versions);
		}
		return versions;
	}

	const series = new WeakMap<readonly Rec[], SeriesRecord[]>();
	function recordsOf(s: State): SeriesRecord[] {
		let records = series.get(s.recs);
		if (!records) {
			records = s.recs.map((n) => ({
				signed: true,
				record: {
					key_id: String(n.key),
					check: String(n.key),
					from: n.frm ? String(n.frm) : null,
					list: n.lv,
					list_hash: `v${n.lv}`,
					time: 0,
					// The model never treats a forged record as `cannot`.
					why: n.why === 'forged' ? 'age' : n.why,
					by: n.by
				} satisfies RecordFacts
			}));
			series.set(s.recs, records);
		}
		return records;
	}

	function view(s: State, d: Dev, anchor?: string): View {
		const made = views.get(s) ?? new Map<string, View>();
		views.set(s, made);
		const name = `${d} ${anchor ?? ''}`;
		const had = made.get(name);
		if (had) return had;
		const facts = factsOf(s, d, anchor);
		made.set(name, facts);
		return facts;
	}

	const views = new WeakMap<State, Map<string, View>>();
	function factsOf(s: State, d: Dev, anchor?: string): View {
		const versions = world(s);
		const who = anchor ?? d;
		return {
			id: d,
			ids: [d],
			first: s.first[d],
			versions: versions.slice(s.first[d] - 1),
			world: versions,
			root: s.root[d].length > 0 ? { key: String(s.root[d][0]), list: s.first[d] } : null,
			records: recordsOf(s),
			made: s.recs.filter((n) => n.by === d && n.why !== 'forged').map((n) => String(n.id)),
			wraps: s.recs
				.filter((n) => n.good.includes(who))
				.map((n) => ({ key: String(n.id), to: who })),
			anchors: anchor === undefined ? [] : [anchor],
			links: [
				...s.recs.filter((n) => n.link && n.frm).map((n) => [String(n.id), String(n.frm)] as const),
				...s.links.map(([a, b]) => [String(a), String(b)] as const)
			],
			stored: m.stored(s, d),
			now: 0
		};
	}

	const has = (v: View): number[] => [...r.keys(r, v).keys()].map(Number).sort((a, b) => a - b);

	function append(
		t: State,
		d: Dev,
		frm: number,
		why: RecWhy,
		good: readonly string[] = m.madeGood(t, d),
		link = true
	): State {
		const id = t.recs.length + 1;
		const made: Rec = { id, key: id, frm, good: [...good].sort(), link, lv: t.listv, by: d, why };
		return {
			...t,
			recs: [...t.recs, made],
			chain: [...t.chain, id],
			T: t.status[d] === 'setup' ? { ...t.T, [d]: union(t.T[d], [id]) } : t.T
		};
	}

	function give(t: State, to: readonly string[], keys: readonly number[]): State {
		return {
			...t,
			recs: t.recs.map((n) => (keys.includes(n.id) ? { ...n, good: union(n.good, to) } : n))
		};
	}

	const noteBy = (s: State, d: Dev, key: number): Note => ({
		key,
		gone: Object.keys(s.remv).sort(),
		writer: d,
		there: s.members.filter((x) => kindOf(x) !== 'device')
	});

	const initial: State = {
		members: [],
		joinv: {},
		remv: {},
		listv: 0,
		recs: [],
		chain: [],
		T: per(() => []),
		root: per(() => []),
		first: per(() => 0),
		status: per(() => 'none'),
		notes: [],
		knows: {},
		fault: null,
		links: []
	};

	/** Steps that a device takes on its own. A state with none is settled. */
	function forced(s: State): Step[] {
		const out: Step[] = [];
		const newest = s.chain.at(-1)!;
		for (const d of m.setup(s)) {
			const v = view(s, d);
			const T = has(v);
			if (!subset(s.T[d], T)) throw new Error(`${d} had a key that its rules do not give it`);
			if (!sameSet(T, s.T[d])) {
				out.push({ kind: 'fetch', d, name: `fetch(${d})`, next: { ...s, T: { ...s.T, [d]: T } } });
				continue;
			}
			const encrypts = r.encrypts(r, v);
			if (encrypts === null) {
				const next = r.next(r, v);
				if (next && 'make' in next && next.make === 'cannot') {
					const from = Number(next.from);
					out.push({
						kind: 'make_key',
						d,
						why: 'cannot',
						from,
						name: `make_key(${d} from ${from}, cannot encrypt with ${newest})`,
						next: append(s, d, from, 'cannot')
					});
				}
				continue;
			}
			const key = Number(encrypts);
			const to = r.wrapsToAdd(r, v).map((w) => w.to);
			if (to.length > 0) {
				out.push({
					kind: 'add_wraps',
					d,
					key,
					to,
					name: `add_wraps(${d} for key ${key})`,
					next: give(s, to, [key])
				});
			}
			for (const [, older] of r.linksToAdd(r, v)) {
				const k = Number(older);
				out.push({
					kind: 'add_link',
					d,
					from: key,
					to: k,
					name: `add_link(${d} from ${key} to ${k})`,
					next: { ...s, links: [...s.links, [key, k]] }
				});
			}
			for (const note of s.notes) {
				if (T.includes(note.key) && !s.chain.includes(note.key)) {
					out.push({
						kind: 'send_again',
						d,
						name: `send_again(${d} note under lost key ${note.key})`,
						next: { ...s, notes: [...s.notes.filter((n) => n !== note), noteBy(s, d, key)] }
					});
				}
			}
		}
		return out;
	}

	function steps(s: State): { steps: Step[]; forced: number } {
		const out: Step[] = [];
		if (s.chain.length === 0) {
			const t: State = {
				...s,
				members: ['C', 'D1', 'P'],
				listv: 1,
				joinv: { D1: 1, P: 1, C: 1 },
				status: { ...s.status, D1: 'setup' },
				first: { ...s.first, D1: 1 }
			};
			out.push({
				kind: 'turn_on',
				d: 'D1',
				name: 'turn_on(D1)',
				next: append(t, 'D1', 0, 'first')
			});
			return { steps: out, forced: 0 };
		}

		out.push(...forced(s));
		const forcedSteps = out.length;
		const newest = s.chain.at(-1)!;
		const room = s.recs.length < maxRecs;
		const passkeys = passkeysOf(s).length;

		for (const d of m.setup(s)) {
			const v = view(s, d);
			const T = s.T[d];
			const settled = sameSet(has(v), T);
			const encrypts = settled ? r.encrypts(r, v) : null;
			const enc = encrypts !== null;
			if (enc && s.notes.length < maxNotes && r.canSend(r, v)) {
				out.push({
					kind: 'write',
					d,
					name: `write(${d})`,
					next: { ...s, notes: [...s.notes, noteBy(s, d, Number(encrypts))] }
				});
			}
			if (enc && room) {
				const aged: View = { ...v, now: AGE_SECONDS };
				kept.set(aged, r.keys(r, v));
				const next = r.next(r, aged);
				if (next && 'make' in next && next.make === 'age') {
					const from = Number(next.from);
					out.push({
						kind: 'make_key',
						d,
						why: 'age',
						from,
						name: `make_key(${d}, 30 days)`,
						next: append(s, d, from, 'age')
					});
				}
			}
			if (s.fault === null && enc && room) {
				const used: State = { ...s, fault: 'used' };
				const bad = (name: string, next: State) => out.push({ kind: 'fault', name, next });
				if (FAULT === 'bug') bad(`BUG_bad_record(${d})`, append(used, d, newest, 'age', [d]));
				if (FAULT === 'partial') {
					for (const x of m.setup(s)) {
						if (x !== d) {
							const good = s.members.filter((member) => member !== x);
							bad(`BUG_record_that_${x}_cannot_open(${d})`, append(used, d, newest, 'age', good));
						}
					}
				}
				if (FAULT === 'link') {
					bad(`BUG_bad_record_and_link(${d})`, append(used, d, newest, 'age', [d], false));
				}
				if (FAULT === 'linkonly') {
					bad(`BUG_bad_link(${d})`, append(used, d, newest, 'age', undefined, false));
				}
				if (FAULT === 'script') {
					const t = append(used, d, newest, 'age', [d], false);
					bad(`SCRIPT_bad_record_and_wipe(${d})`, {
						...t,
						status: { ...t.status, [d]: 'wiped' },
						T: { ...t.T, [d]: [] }
					});
				}
			}
			if (s.fault === null && (FAULT === 'pbug' || FAULT === 'pwrap')) {
				out.push({ kind: 'fault', name: `BUG_for_good(${d})`, next: { ...s, fault: [FAULT, d] } });
			}
			if (settled && s.listv < maxList) {
				for (const x of s.members) {
					if (kindOf(x) === 'code' || x === d) continue;
					const knew = isDevice(x) ? union(s.T[x], m.opens(s, x)) : m.opens(s, x);
					let t: State = {
						...s,
						knows: { ...s.knows, [x]: knew },
						members: s.members.filter((member) => member !== x),
						listv: s.listv + 1,
						remv: { ...s.remv, [x]: s.listv + 1 }
					};
					if (isDevice(x)) {
						t = { ...t, status: { ...t.status, [x]: 'removed' }, T: { ...t.T, [x]: [] } };
					}
					t = { ...t, notes: m.onlyReadable(t) };
					const without = { ...world(t).at(-1)!.version, prev: v.versions.at(-1)?.hash ?? null };
					const from = Number(r.comesWith(r, v, without)?.record?.from ?? 0);
					out.push({
						kind: 'remove',
						d,
						r: x,
						from,
						name: `remove(${d} removes ${x})`,
						next: append(t, d, from, 'removal')
					});
				}
			}
			if (settled && s.listv < maxList && passkeys < maxPasskeys) {
				const p = `P${passkeys + 1}`;
				const t: State = {
					...s,
					members: union(s.members, [p]),
					listv: s.listv + 1,
					joinv: { ...s.joinv, [p]: s.listv + 1 }
				};
				const adds = { ...world(t).at(-1)!.version, prev: v.versions.at(-1)?.hash ?? null };
				const wraps = r.comesWith(r, v, adds)?.wraps;
				if (wraps) {
					const keys = m.madeGood(t, d).includes(p) ? wraps.map((w) => Number(w.key)) : [];
					out.push({
						kind: 'add_passkey',
						d,
						p,
						name: `add_passkey(${d} adds ${p})`,
						next: give(t, [p], keys)
					});
				}
			}
			if (enc && m.wrapsWell(s, d) && s.listv < maxList) {
				for (const x of devices) {
					if (s.status[x] !== 'none') continue;
					const answer = r.answer(r, v, [x]);
					if (!answer || answer.links.length > 0) continue;
					const keys = answer.wraps.map((w) => Number(w.key));
					let t: State = {
						...s,
						members: union(s.members, [x]),
						listv: s.listv + 1,
						joinv: { ...s.joinv, [x]: s.listv + 1 },
						first: { ...s.first, [x]: s.listv + 1 },
						status: { ...s.status, [x]: 'setup' },
						root: { ...s.root, [x]: [Number(encrypts)] }
					};
					t = give(t, [x], keys);
					t = { ...t, T: { ...t.T, [x]: has(view(t, x)) } };
					out.push({ kind: 'ask', d, x, keys, name: `ask(${d} sets up ${x})`, next: t });
				}
			}
		}

		for (const x of devices) {
			if (s.status[x] !== 'none' || s.listv >= maxList) continue;
			for (const anchor of s.members) {
				const trustsKey1 = kindOf(anchor) !== 'device' && s.joinv[anchor] === 1;
				if (!trustsKey1 || !m.rec(s, 1).good.includes(anchor)) continue;
				const before: State = {
					...s,
					first: { ...s.first, [x]: 1 },
					root: { ...s.root, [x]: [1] }
				};
				const keys = has(view(before, x, anchor));
				const t: State = {
					...before,
					members: union(s.members, [x]),
					listv: s.listv + 1,
					joinv: { ...s.joinv, [x]: s.listv + 1 },
					status: { ...s.status, [x]: 'setup' },
					T: { ...s.T, [x]: keys }
				};
				out.push({
					kind: 'setup_from',
					x,
					r: anchor,
					keys,
					name: `setup_from(${x} uses ${anchor})`,
					next: give(t, [x], keys)
				});
			}
		}

		const fault = (name: string, next: State) => out.push({ kind: 'fault', name, next });
		if (FAULT === 'cycle' && s.fault === null && m.setup(s).length >= 2) {
			fault('CYCLE(each device makes wraps that the next one cannot open)', {
				...s,
				fault: ['cycle']
			});
		}
		if (FAULT === 'drift' && s.fault === null && m.setup(s).length >= 2) {
			fault('DRIFT(no device opens a wrap that another one makes)', { ...s, fault: ['drift'] });
		}
		if (m.persistent(s)) {
			fault('FIX(the bug is gone from every device)', { ...s, fault: 'fixed' });
		}
		if (FAULT === 'forge' && s.fault === null && s.recs.length < hard) {
			for (const x of Object.keys(s.knows).sort()) {
				const known = s.knows[x]!;
				if (!isDevice(x) || known.length === 0) continue;
				for (const lv of union([s.remv[x]! - 1], [s.listv])) {
					const id = s.recs.length + 1;
					const forged: Rec = {
						id,
						key: id,
						frm: Math.max(...known),
						good: union(s.members, [x]),
						link: true,
						lv,
						by: x,
						why: 'forged'
					};
					fault(`FORGE(server shows a record by ${x}, removed, with list version ${lv})`, {
						...s,
						fault: 'used',
						recs: [...s.recs, forged],
						chain: [...s.chain, id],
						knows: { ...s.knows, [x]: union(known, [id]) }
					});
				}
			}
		}
		if (FAULT === 'repeat' && s.fault === null && s.recs.length < hard) {
			for (const x of Object.keys(s.knows).sort()) {
				for (const k of s.knows[x]!.filter((key) => s.chain.includes(key))) {
					for (const lv of union([s.remv[x]! - 1], [s.listv])) {
						const id = s.recs.length + 1;
						const again: Rec = {
							id,
							key: k,
							frm: newest,
							good: [],
							link: false,
							lv,
							by: x,
							why: 'forged'
						};
						fault(
							`REPEAT(server shows a record with the key id of key ${k}, which ${x} has, with list version ${lv})`,
							{ ...s, fault: 'used', recs: [...s.recs, again], chain: [...s.chain, id] }
						);
					}
				}
			}
		}
		return { steps: out, forced: forcedSteps };
	}

	function check(s: State, quiet: boolean): string | null {
		if (s.chain.length === 0) return null;
		for (const note of s.notes) {
			for (const x of note.gone) {
				if (m.closure(s, s.knows[x] ?? []).includes(note.key)) {
					return `P3: ${x} was removed before a note was written under key ${note.key}, and knows it`;
				}
			}
		}
		for (const [a, b] of s.links) {
			if (m.rec(s, b).lv > m.rec(s, a).lv) {
				return `I1: a link goes from key ${a} to key ${b}, which has a later list version`;
			}
		}
		for (const n of s.recs) {
			for (const x of n.good) {
				const removed = s.remv[x];
				if (n.why !== 'forged' && removed !== undefined && removed <= n.lv) {
					return `I2: key ${n.id} has a wrap for ${x}, removed before its list version`;
				}
			}
		}
		let tail = 0;
		for (let i = s.chain.length - 1; i >= 0 && m.rec(s, s.chain[i]!).why === 'cannot'; i--) tail++;
		if (s.recs.length > hard || tail > devices.length) {
			return `LOOP: ${s.recs.length} records, the last ${tail} are \`cannot\``;
		}
		for (const i of s.chain) {
			const made = m.rec(s, i);
			if (made.why !== 'cannot') continue;
			for (const j of m.skippedBy(s, i)) {
				const q = m.rec(s, j);
				if (
					q.why === 'cannot' &&
					q.by !== made.by &&
					(flaw === 'gonebars' || m.inListAt(s, q.by, made.lv)) &&
					m.skippedBy(s, j).some((x) => m.rec(s, x).by === made.by)
				) {
					return `TURNS: ${made.by} and ${q.by} take turns: key ${i} skips key ${j}, which skipped ${made.by}`;
				}
			}
		}
		const devs = m.setup(s);
		const waiting = devs.filter(
			(d) => m.settled(s, d) && !m.encrypts(s, d) && m.waits(s, d, m.cannotFrom(s, d))
		);
		const bugged =
			m.faultName(s) === 'pbug' || m.faultName(s) === 'pwrap' ? m.faultDevice(s) : null;
		if (bugged) {
			for (const d of waiting) {
				if (d !== bugged) return `S5: ${d} does not have the bug, and waits`;
			}
		}
		const others = s.members.filter((x) => kindOf(x) !== 'device');
		for (const note of s.notes) {
			if (FAULT === 'none' || (bugged && note.writer !== bugged)) {
				for (const x of others) {
					if (note.there.includes(x) && !m.opens(s, x).includes(note.key)) {
						return `S7: ${note.writer} wrote a note under key ${note.key}, and ${x} cannot open it`;
					}
				}
			}
		}
		for (const d of devs) {
			if (!m.settled(s, d)) continue;
			for (const n of s.recs) {
				if (n.why !== 'forged' && n.good.includes(d) && !s.T[d].includes(n.id)) {
					return `DEAD: ${d} has a wrap of key ${n.id} that opens, and does not take it`;
				}
			}
		}
		if (!quiet) return null;
		for (const d of waiting) {
			const signerInList = m
				.wouldSkip(s, m.cannotFrom(s, d))
				.some((i) => m.bars(s, d, i) && s.members.includes(m.rec(s, i).by));
			if (!signerInList) return `S8: ${d} waits for a device that is not in the list`;
		}
		const enc = devs.filter((d) => m.encrypts(s, d));
		for (const d of devs) {
			if (!enc.includes(d) && !waiting.includes(d)) {
				return `S1: ${d} is set up, cannot encrypt, and has nothing to do`;
			}
		}
		if (s.fault === 'fixed' && waiting.length > 0) {
			return `S6: the fault is gone, and ${waiting[0]} still waits`;
		}
		if (devs.length > 0 && enc.length === 0) {
			return 'S2: no device can encrypt, and none has anything to do';
		}
		const n = m.rec(s, s.chain.at(-1)!);
		for (const note of s.notes) {
			const holders = devs.filter((d) => s.T[d].includes(note.key));
			if (holders.length === 0 && !others.some((x) => m.opens(s, x).includes(note.key))) {
				return `S3: no recipient has key ${note.key}, and a note is under it`;
			}
			for (const d of enc) {
				if (!s.T[d].includes(note.key) && holders.some((h) => enc.includes(h))) {
					return `S3: ${d} cannot read a note under key ${note.key}, and no device will add a link`;
				}
			}
		}
		for (const d of enc) {
			const stored = m.stored(s, d);
			const closed = s.members.filter((x) => !stored.includes(x));
			if (closed.length > 0) {
				return `S4: a good device encrypts with key ${n.id}, and ${JSON.stringify(closed)} cannot open it`;
			}
		}
		return null;
	}

	function fetched(s: State): State {
		if (s.chain.length === 0) return s;
		let T = s.T;
		for (const d of m.setup(s)) {
			const now = has(view(s, d));
			if (!sameSet(now, s.T[d])) T = { ...T, [d]: now };
		}
		return T === s.T ? s : { ...s, T };
	}

	const index = new Map<string, number>([[keyOf(initial), 0]]);
	const parent: number[] = [-1];
	const names: string[] = [''];
	const queue: State[] = [initial];
	for (let at = 0; at < queue.length; at++) {
		const s = queue[at]!;
		queue[at] = initial;
		const found = steps(s);
		const taken = found.steps.map((step): Step => ({ ...step, next: fetched(step.next) }));
		o.visit?.(s, taken);
		const bad = check(s, s.chain.length > 0 && found.forced === 0);
		if (bad) {
			const trace: string[] = [];
			for (let k = at; parent[k]! >= 0; k = parent[k]!) trace.push(names[k]!);
			return { states: index.size, violation: bad, trace: trace.reverse() };
		}
		for (const step of taken) {
			const key = keyOf(step.next);
			if (!index.has(key)) {
				index.set(key, queue.length);
				parent.push(at);
				names.push(step.name);
				queue.push(step.next);
			}
		}
	}
	return { states: index.size, violation: null, trace: [] };
}
