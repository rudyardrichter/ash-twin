import { describe, expect, it } from 'vitest';

import { SharedList } from './shared-list';
import { Device, type Tab } from './tabs-testing';

function random(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const KEY = 'ashtwin:orders';
const IDS = ['a', 'b', 'c', 'd', 'e'];

type Step = 'add' | 'delete' | 'arrive' | 'hear' | 'has' | 'reload' | 'close' | 'open' | 'full';
const STEPS: Step[] = [
	'add',
	'add',
	'delete',
	'arrive',
	'hear',
	'hear',
	'has',
	'reload',
	'close',
	'open',
	'full'
];

interface Page {
	tab: Tab;
	list: SharedList;
}

function play(seed: number, strict: boolean) {
	const next = random(seed);
	const pick = <T>(all: T[]): T => all[Math.floor(next() * all.length)]!;
	const device = new Device();
	const older = IDS.filter(() => next() < 0.3);
	if (older.length > 0) device.stored.set(KEY, JSON.stringify(older));
	const kept = new Set(older);
	const deleted = new Set<string>();
	const load = (): Page => {
		const tab = device.open();
		return { tab, list: tab.run(() => new SharedList(KEY, strict)) };
	};
	const pages = [load(), load(), ...(next() < 0.5 ? [load()] : [])];
	const run: string[] = [];
	for (let n = 0; n < 40; n++) {
		const step = pick(STEPS);
		const i = Math.floor(next() * pages.length);
		const page = pages[i]!;
		const id = pick(IDS);
		run.push(['add', 'delete', 'has'].includes(step) ? `${step} ${id} in ${i}` : `${step} ${i}`);
		if (step === 'add') {
			const refused = device.refused;
			page.tab.run(() => page.list.add(id));
			if (device.refused === refused && !deleted.has(id)) kept.add(id);
		} else if (step === 'delete') {
			page.tab.run(() => page.list.delete([id]));
			deleted.add(id);
			kept.delete(id);
		} else if (step === 'arrive') page.tab.arrive();
		else if (step === 'hear') page.tab.hear();
		else if (step === 'has') page.tab.run(() => page.list.hasNow(id));
		else if (step === 'reload') {
			page.tab.close();
			pages[i] = load();
		} else if (step === 'close' && pages.length > 1) {
			page.tab.close();
			pages.splice(i, 1);
		} else if (step === 'open' && pages.length < 3) pages.push(load());
		else if (step === 'full') device.full = !device.full;
	}
	device.full = false;
	device.settle();
	return { pages, kept: [...kept].sort(), fresh: load(), run: run.join(', ') };
}

describe('a list that tabs write, each from its own copy', () => {
	it.each(Array.from({ length: 300 }, (_, seed) => [seed, seed % 2 === 0] as const))(
		'keeps each id that a tab added and no tab deleted, run %i (strict %s)',
		(seed, strict) => {
			const { pages, kept, fresh, run } = play(seed, strict);
			for (const { list } of [...pages, fresh])
				expect(
					kept.filter((id) => !list.has(id)),
					run
				).toEqual([]);
		}
	);
});
