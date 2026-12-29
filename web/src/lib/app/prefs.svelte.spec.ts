// The prefs only reach the app through `apply()` stamping <html>, so a test
// must read <html> and not the setter's field.

import { afterEach, describe, expect, it } from 'vitest';

import {
	BOX_DIAL,
	HEADING_DIAL,
	LIST_DIAL,
	MONOS,
	NOTE_DIAL,
	PREF_DEFAULTS,
	SERIFS,
	TITLE_DIAL,
	UI_DIAL,
	dialOptions,
	inheritDials,
	monoVariations,
	phoneSurface,
	prefs,
	storedScale,
	type SizeDial
} from './prefs.svelte';

const stamped = (prop: string) => getComputedStyle(document.documentElement).getPropertyValue(prop);

const DIALS: [name: string, dial: SizeDial, prop: string, key: string, set: (v: string) => void][] =
	[
		['note', NOTE_DIAL, '--note-scale', 'ashtwin-note-size', (v) => prefs.set('noteSize', v)],
		[
			'heading',
			HEADING_DIAL,
			'--heading-scale',
			'ashtwin-heading-size',
			(v) => prefs.set('headingSize', v)
		],
		['title', TITLE_DIAL, '--title-scale', 'ashtwin-title-size', (v) => prefs.set('titleSize', v)],
		['list', LIST_DIAL, '--list-scale', 'ashtwin-list-size', (v) => prefs.set('listSize', v)],
		['ui', UI_DIAL, '--ui-scale', 'ashtwin-ui-size', (v) => prefs.set('uiSize', v)],
		['box', BOX_DIAL, '--box-scale', 'ashtwin-ui-box', (v) => prefs.set('uiBox', v)]
	];

afterEach(() => DIALS.forEach(([, , , , set]) => set('1')));

describe.each(DIALS)('%s dial', (_name, dial, prop, key, set) => {
	it('offers 1 and opens on it', () => {
		expect(dial.scales.filter((s) => s === '1')).toEqual(['1']);
		prefs.apply();
		expect(stamped(prop)).toBe('1');
	});

	it('rises with the label', () => {
		const scales = dial.scales.map(Number);
		expect(scales).toEqual([...scales].sort((a, b) => a - b));
	});

	it('stamps and persists every rung', () => {
		for (const s of dial.scales) {
			set(s);
			expect(stamped(prop)).toBe(s);
			expect(localStorage.getItem(key)).toBe(s);
		}
	});

	it.each([false, true])('names every rung once (phone: %s)', (phone) => {
		const names = dialOptions(dial, phone).map(([n]) => n);
		expect(new Set(names).size).toBe(names.length);
	});
});

describe('dial labels', () => {
	it('reads the size the app has always drawn, off each shell', () => {
		const opt = (d: SizeDial, phone: boolean) =>
			dialOptions(d, phone).find(([, s]) => s === '1')![0];
		expect([opt(NOTE_DIAL, false), opt(NOTE_DIAL, true)]).toEqual(['11pt', '13pt']);
		expect([opt(HEADING_DIAL, false), opt(HEADING_DIAL, true)]).toEqual(['14pt', '16pt']);
		expect([opt(TITLE_DIAL, false), opt(TITLE_DIAL, true)]).toEqual(['12pt', '17pt']);
		expect([opt(LIST_DIAL, false), opt(LIST_DIAL, true)]).toEqual(['11pt', '13pt']);
		expect([opt(UI_DIAL, false), opt(UI_DIAL, true)]).toEqual(['9pt', '9pt']);
		expect([opt(BOX_DIAL, false), opt(BOX_DIAL, true)]).toEqual(['44px', '44px']);
	});

	// Only scale 1 keeps the base px, under the nearest point label.
	it('spends true points on the rungs either side', () => {
		expect(dialOptions(NOTE_DIAL, false).map(([n]) => n)).toEqual([
			'9pt',
			'10pt',
			'11pt',
			'12pt',
			'13pt',
			'14pt',
			'16pt'
		]);
		expect(dialOptions(BOX_DIAL, false).map(([n]) => n)).toEqual([
			'36px',
			'40px',
			'44px',
			'48px',
			'52px'
		]);
	});
});

describe('storage', () => {
	it('snaps a value the ladder no longer offers to the nearest rung', () => {
		localStorage.setItem('ashtwin-note-size', '1.25');
		expect(storedScale('ashtwin-note-size', NOTE_DIAL)).toBe('1.2874');
		localStorage.setItem('ashtwin-note-size', '0.8');
		expect(storedScale('ashtwin-note-size', NOTE_DIAL)).toBe('0.8276');
		localStorage.removeItem('ashtwin-note-size');
	});

	it('falls back to 1 on a missing or unreadable value', () => {
		localStorage.setItem('ashtwin-ui-size', 'huge');
		expect(storedScale('ashtwin-ui-size', UI_DIAL)).toBe('1');
		localStorage.removeItem('ashtwin-ui-size');
		expect(storedScale('ashtwin-ui-size', UI_DIAL)).toBe('1');
	});

	it.each(DIALS)('moves the %s dial and no other', (_name, dial, prop, _key, set) => {
		set(dial.scales.at(-1)!);
		for (const [, , other] of DIALS)
			expect(stamped(other), other).toBe(other === prop ? dial.scales.at(-1) : '1');
	});
});

describe('the dials that once followed another', () => {
	const KEYS = [
		'ashtwin-note-size',
		'ashtwin-heading-size',
		'ashtwin-ui-size',
		'ashtwin-list-size'
	];
	afterEach(() => KEYS.forEach((k) => localStorage.setItem(k, '1')));

	it('start on the size the device showed', () => {
		KEYS.forEach((k) => localStorage.removeItem(k));
		localStorage.setItem('ashtwin-note-size', '1.4713');
		localStorage.setItem('ashtwin-ui-size', '0.7778');
		inheritDials();
		expect(localStorage.getItem('ashtwin-heading-size')).toBe('1.4737');
		expect(localStorage.getItem('ashtwin-list-size')).toBe('0.7619');
	});

	it('follow nothing once the app has started', () => {
		KEYS.forEach((k) => localStorage.removeItem(k));
		inheritDials();
		localStorage.setItem('ashtwin-note-size', '1.4713');
		inheritDials();
		expect(localStorage.getItem('ashtwin-heading-size')).toBe('1');
	});

	it('keep a size the user set', () => {
		localStorage.setItem('ashtwin-heading-size', '1.0526');
		localStorage.setItem('ashtwin-note-size', '1.4713');
		inheritDials();
		expect(localStorage.getItem('ashtwin-heading-size')).toBe('1.0526');
	});
});

describe('the surface that sets the defaults', () => {
	it('is the phone at /m on any device, and the desktop at every other path', () => {
		for (const path of ['/m', '/m/notes', '/m/n/abc'])
			expect(phoneSurface(new URL(`http://app${path}`)), path).toBe(true);
		for (const path of ['/', '/n/abc', '/more'])
			expect(phoneSurface(new URL(`http://app${path}`)), path).toBe(false);
	});
});

describe('the fonts', () => {
	const JUNICODE = SERIFS[1]![1];
	const kind = () => document.documentElement.dataset.listTitles;
	afterEach(() => {
		for (const key of ['serif', 'serifH', 'serifT', 'sans', 'listTitles'] as const)
			prefs.set(key, PREF_DEFAULTS[key]);
	});

	it.each([
		['serif', '--serif', 'ashtwin-serif'],
		['serifH', '--serif-h', 'ashtwin-serif-h'],
		['serifT', '--serif-t', 'ashtwin-serif-t'],
		['sans', '--sans', 'ashtwin-sans']
	] as const)('stamp %s as %s and store it', (key, token, stored) => {
		prefs.set(key, JUNICODE);
		expect(stamped(token)).toBe(JUNICODE);
		expect(localStorage.getItem(stored)).toBe(JUNICODE);
	});

	it('change the interface font and the body font apart', () => {
		prefs.set('sans', JUNICODE);
		expect(stamped('--serif')).toBe(PREF_DEFAULTS.serif);
		prefs.set('sans', PREF_DEFAULTS.sans);
		prefs.set('serif', JUNICODE);
		expect(stamped('--sans')).toBe(PREF_DEFAULTS.sans);
	});

	it.each(['serifH', 'serifT'] as const)('lets %s follow the body font again', (key) => {
		const token = key === 'serifH' ? '--serif-h' : '--serif-t';
		prefs.set(key, JUNICODE);
		prefs.set(key, 'match');
		expect(document.documentElement.style.getPropertyValue(token)).toBe('');
	});

	it('stamp the list font, its kind, and store it', () => {
		for (const [choice, face, of] of [
			['sans', PREF_DEFAULTS.sans, 'sans'],
			['serif', PREF_DEFAULTS.serif, 'serif'],
			[JUNICODE, JUNICODE, 'serif'],
			[PREF_DEFAULTS.sans, PREF_DEFAULTS.sans, 'sans']
		] as const) {
			prefs.set('listTitles', choice);
			expect(stamped('--list-face'), choice).toBe(face);
			expect(kind(), choice).toBe(of);
			expect(localStorage.getItem('ashtwin-list-titles')).toBe(choice);
		}
	});

	it('move a list that follows the interface or the body with it', () => {
		prefs.set('listTitles', 'sans');
		prefs.set('sans', JUNICODE);
		expect([stamped('--list-face'), kind()]).toEqual([JUNICODE, 'serif']);
		prefs.set('listTitles', 'serif');
		prefs.set('serif', SERIFS[2]![1]);
		expect([stamped('--list-face'), kind()]).toEqual([SERIFS[2]![1], 'serif']);
	});
});

describe('bullets', () => {
	afterEach(() => prefs.set('bullets', PREF_DEFAULTS.bullets));

	it('stamps the choice on <html> and stores it', () => {
		for (const mark of ['dash', 'dot'] as const) {
			prefs.set('bullets', mark);
			expect(document.documentElement.dataset.bullets).toBe(mark);
			expect(localStorage.getItem('ashtwin-bullets')).toBe(mark);
		}
	});
});

describe('spellcheck', () => {
	afterEach(() => prefs.set('spellcheck', PREF_DEFAULTS.spellcheck));

	it('is on by default, and a change is stored', () => {
		expect(PREF_DEFAULTS.spellcheck).toBe('on');
		prefs.set('spellcheck', 'off');
		expect(prefs.spellcheck).toBe('off');
		expect(localStorage.getItem('ashtwin-spellcheck')).toBe('off');
	});
});

describe('editor mono', () => {
	afterEach(() => prefs.set('mono', MONOS[0]!.stack));

	// Axes left on the previous face's value would render Recursive proportional
	// in a monospace editor, or set MONO on a family without that axis.
	it.each(MONOS)('stamps $name as both stack and axes', (face) => {
		prefs.set('mono', face.stack);
		expect(stamped('--mono-edit')).toBe(face.stack);
		expect(stamped('--mono-edit-vf')).toBe(monoVariations(face.stack));
	});

	it('leaves the chrome mono alone', () => {
		const chrome = stamped('--mono');
		prefs.set('mono', MONOS.at(-1)!.stack);
		expect(stamped('--mono')).toBe(chrome);
		expect(stamped('--mono-edit')).not.toBe(chrome);
	});

	it('survives a reload through localStorage', () => {
		prefs.set('mono', MONOS[2]!.stack);
		expect(localStorage.getItem('ashtwin-mono')).toBe(MONOS[2]!.stack);
	});
});
