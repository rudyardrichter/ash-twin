// The user's prefs from the server, cached in localStorage so the crest and
// the nav paint them offline and on the first frame.

import { browser } from '$app/environment';

import { getPrefs, onboard, putPrefs, type UserPrefs } from '$lib/api/client';
import { normalize } from '$lib/notes/query';

import { dropRejection } from './errors';

/** Clear of --electric (machinery) and of --sage at 105 (links). */
export const PALETTE: readonly [name: string, hue: number][] = [
	['red', 0],
	['vermilion', 25],
	['amber', 45],
	['ochre', 65],
	['green', 140],
	['teal', 170],
	['cyan', 190],
	['violet', 270],
	['magenta', 300],
	['rose', 330]
];

/** --electric's band, reserved for live machinery. The server rejects it too. */
export const MACHINERY = { from: 210, to: 250 } as const;

export function allowed(hue: number): boolean {
	return (
		Number.isInteger(hue) && hue >= 0 && hue < 360 && (hue < MACHINERY.from || hue > MACHINERY.to)
	);
}

/** FNV-1a, so a handle gets the same swatch on every device. */
export function defaultHue(handle: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < handle.length; i++) {
		h ^= handle.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return PALETTE[(h >>> 0) % PALETTE.length]![1];
}

/** The crest only uses the hue and sets its own strength. */
export function hueHex(hue: number): string {
	const s = 0.5;
	const l = 0.45;
	const k = (n: number) => (n + hue / 30) % 12;
	const a = s * Math.min(l, 1 - l);
	const ch = (n: number) =>
		Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))))
			.toString(16)
			.padStart(2, '0');
	return `#${ch(0)}${ch(8)}${ch(4)}`;
}

const KEY = 'ashtwin:color';

/** Matches MAX_PINS in core/src/prefs.rs. */
export const MAX_PINS = 24;

/** localStorage is user-writable. */
function cached(): UserPrefs {
	const unset: UserPrefs = { hue: null, toured: false, pins: [] };
	try {
		const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
		const { hue, toured, pins } = (v ?? {}) as Record<string, unknown>;
		return {
			hue: typeof hue === 'number' && allowed(hue) ? hue : null,
			toured: typeof toured === 'boolean' ? toured : false,
			pins: Array.isArray(pins) && pins.every((q) => typeof q === 'string') ? pins : []
		};
	} catch {
		return unset;
	}
}

class Color {
	hue = $state<number | null>(null);
	toured = $state(false);
	pins = $state<string[]>([]);
	/** Whether this page has had the server's prefs. Until then every field
	    may be stale. */
	heard = $state(false);
	#loaded = false;
	#writes = 0;
	#latest = { hue: 0, pins: 0 };
	#confirmed: UserPrefs = { hue: null, toured: false, pins: [] };
	/** Write responses arrive in any order. */
	#confirmedN = 0;

	constructor() {
		if (!browser) return;
		const p = cached();
		this.#confirmed = p;
		this.hue = p.hue;
		this.toured = p.toured;
		this.pins = p.pins;
	}

	#cache() {
		try {
			localStorage.setItem(
				KEY,
				JSON.stringify({ hue: this.hue, toured: this.toured, pins: this.pins })
			);
		} catch {
			// Storage blocked; on the next load the crest stays sage until the
			// server responds.
		}
	}

	/** The response may omit `pins`. */
	#heard(p: UserPrefs) {
		this.#confirmed = { ...p, pins: p.pins ?? [] };
		this.hue = p.hue;
		this.toured = p.toured;
		this.pins = this.#confirmed.pins;
		this.heard = true;
		this.#cache();
	}

	async #put(patch: Parameters<typeof putPrefs>[0]) {
		const n = ++this.#writes;
		if (patch.hue !== undefined) this.#latest.hue = n;
		if (patch.pins !== undefined) this.#latest.pins = n;
		try {
			const p = await putPrefs(patch);
			if (n > this.#confirmedN) {
				this.#confirmedN = n;
				this.#confirmed = { ...p, pins: p.pins ?? [] };
			}
			if (n === this.#writes) this.#heard(p);
		} catch (err) {
			if (n === this.#latest.hue) this.hue = this.#confirmed.hue;
			if (n === this.#latest.pins) this.pins = this.#confirmed.pins;
			throw err;
		}
	}

	/** An offline load keeps the cached value. */
	load() {
		if (this.#loaded) return;
		this.#loaded = true;
		getPrefs().then(
			(p) => this.#heard(p),
			() => {
				this.#loaded = false;
				dropRejection('color prefs; the cached value stands')();
			}
		);
	}

	/** The welcome note's id, when this call wrote it. */
	async onboard(hue: number): Promise<string | null> {
		const { welcome, ...prefs } = await onboard(hue);
		this.#heard(prefs);
		return welcome;
	}

	async set(hue: number) {
		this.hue = hue;
		await this.#put({ hue });
	}

	pinned(q: string): boolean {
		return this.pins.includes(normalize(q));
	}

	canToggle(q: string): boolean {
		return this.pinned(q) || this.pins.length < MAX_PINS;
	}

	/** The blank query is the nav's fixed `all`, never a pin. The write
	    replaces the server's whole list, so it waits until that list is known. */
	async togglePin(q: string) {
		const key = normalize(q);
		if (!key) return;
		if (!this.heard) {
			const p = await getPrefs();
			// a second click's fetch may resolve after the first click's write
			if (!this.heard) this.#heard(p);
		}
		if (!this.canToggle(key)) return;
		this.pins = this.pinned(key) ? this.pins.filter((p) => p !== key) : [...this.pins, key];
		await this.#put({ pins: this.pins });
	}

	async finishTour() {
		this.toured = true;
		this.#cache();
		await putPrefs({ toured: true });
	}
}

export const color = new Color();
