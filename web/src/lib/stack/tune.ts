import {
	FOCI,
	MOMENTA,
	PANE_SCROLL,
	SNAPS,
	TRACKS,
	TUNE_KEY,
	feel,
	setFeel,
	type PaneScrollConfig
} from './scroll';

type Dial = keyof PaneScrollConfig;
const DIALS = Object.keys(PANE_SCROLL) as Dial[];
const CHOICES: Partial<Record<Dial, readonly string[]>> = {
	track: TRACKS,
	momentum: MOMENTA,
	snap: SNAPS,
	focus: FOCI
};
/* The slider ranges of docs/mockups/pane-scroll.html; change both together.
   Outside them a zero stepPx hangs the tab and a zero response divides by zero. */
const RANGES: Partial<Record<Dial, readonly [number, number]>> = {
	gain: [0.4, 2.5],
	axisRatio: [1, 3],
	gapMs: [40, 300],
	decayRun: [2, 7],
	decayRatio: [0.5, 0.98],
	velWindowMs: [20, 160],
	projectMs: [0, 450],
	maxFling: [1, 8],
	pageThreshold: [0.05, 0.6],
	flickVel: [0.3, 6],
	friction: [0.99, 0.999],
	response: [0.12, 0.9],
	damping: [0.4, 1.2],
	stepPx: [15, 240],
	stepMs: [60, 450],
	rubber: [0, 1],
	rubberDim: [0.05, 1]
};

interface Tuner {
	set(dials: Partial<PaneScrollConfig>): string;
	reset(): string;
	print(): string;
}

declare global {
	interface Window {
		paneScroll?: Tuner;
	}
}

export function print(c: PaneScrollConfig): string {
	const lines = DIALS.map((k) => {
		const v = c[k];
		const shown = typeof v === 'string' ? `'${v}'` : typeof v === 'number' ? +v.toFixed(4) : v;
		return `\t${k}: ${shown}`;
	});
	return `export const PANE_SCROLL = {\n${lines.join(',\n')}\n} as const;`;
}

export function sanitize(raw: unknown): Partial<PaneScrollConfig> {
	const out: Record<string, unknown> = {};
	if (typeof raw !== 'object' || raw === null) return out;
	for (const [k, v] of Object.entries(raw)) {
		const dial = DIALS.find((d) => d === k);
		const range = dial && RANGES[dial];
		const ok =
			dial !== undefined &&
			typeof v === typeof PANE_SCROLL[dial] &&
			(!range || (typeof v === 'number' && v >= range[0] && v <= range[1])) &&
			(CHOICES[dial]?.includes(String(v)) ?? true);
		if (ok) out[k] = v;
		else
			console.warn(
				`paneScroll: ignoring ${k}: ${JSON.stringify(v)}${range ? `, outside ${range[0]} to ${range[1]}` : ''}`
			);
	}
	return out;
}

function stored(): Partial<PaneScrollConfig> {
	try {
		return sanitize(JSON.parse(localStorage.getItem(TUNE_KEY) ?? '{}'));
	} catch {
		return {};
	}
}

function keep(dials: Partial<PaneScrollConfig>) {
	setFeel({ ...PANE_SCROLL, ...dials });
	try {
		localStorage.setItem(TUNE_KEY, JSON.stringify(dials));
	} catch {
		// storage blocked
	}
}

function show(): string {
	const block = print(feel());
	console.log(block);
	return block;
}

export function install() {
	setFeel({ ...PANE_SCROLL, ...stored() });
	window.paneScroll = {
		set: (dials) => {
			keep({ ...stored(), ...sanitize(dials) });
			return show();
		},
		reset: () => {
			setFeel(PANE_SCROLL);
			try {
				localStorage.removeItem(TUNE_KEY);
			} catch {
				// storage blocked
			}
			return show();
		},
		print: show
	};
}
