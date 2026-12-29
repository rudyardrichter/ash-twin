// This file is a measure, not a test. It times how long the main thread is
// busy for one typed character in each editor. Run it with
//
//   VITE_MEASURE=1 npx vitest run --project client src/lib/app/main-thread.svelte.spec.ts
//
// It prints medians and records nothing, so compare two builds on one machine,
// back to back. `dispatch` is the input handlers and the transaction alone;
// `all tasks` is Chromium's TaskDuration, which also counts the frame after.

import { EditorView } from '@codemirror/view';
import { cdp } from 'vitest/browser';
import { describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';

import '$lib/styles/kp.css';

import { makeBody, rng } from '$lib/bench/corpus';
import { measurerOf } from '$lib/notes/kp.svelte';

import { mountBlockEditor } from './block-editor';
import { mountEditor } from './editor';
import type { CollabTarget } from './editor-core';
import { mountMobileEditor } from './mobile-editor';
import { mountParaEditor } from './para-editor';

const on = import.meta.env.VITE_MEASURE === '1';

const BURST = 25;
const ROUNDS = 15;
const PASTE = { note: () => 'measure' };

const rand = rng(0x7e57);
/** Each body of the bench corpus is about 1 KB and starts with a heading. */
const BODY = Array.from({ length: 64 }, (_, i) => makeBody(rand, i, 64)).join('\n\n');
const HEAD = BODY.indexOf('\n\n# ', BODY.length >> 1) + 2;
/** The paragraph below a heading in the middle of the note. */
const FROM = BODY.indexOf('\n\n', HEAD) + 2;
const TO = BODY.indexOf('\n\n', FROM);

/** Types one character and returns the ms that its handlers took. */
type Typist = () => number;
interface Mounted {
	destroy(): void;
	type: Typist;
}
type Mount = (host: HTMLElement, collab: CollabTarget) => Promise<Mounted>;

const BLOCK = {
	doc: BODY,
	from: FROM,
	to: TO,
	caret: FROM,
	paste: PASTE,
	onExit: () => {},
	onRange: () => {},
	onIntent: () => {}
};

/** A CodeMirror editor, with the paragraph scrolled into its viewport. */
async function cm(host: HTMLElement, editor: { destroy(): void }): Promise<Mounted> {
	const view = EditorView.findFromDOM(host)!;
	view.dispatch({
		selection: { anchor: FROM },
		effects: EditorView.scrollIntoView(FROM, { y: 'center' })
	});
	await sleep(300);
	expect(view.visibleRanges.some((r) => r.from <= FROM && FROM <= r.to)).toBe(true);
	const type = () => {
		const at = view.state.selection.main.head;
		const spec = {
			changes: { from: at, insert: 'x' },
			selection: { anchor: at + 1 },
			userEvent: 'input.type'
		};
		const start = performance.now();
		// CodeMirror calls each input handler first; one that returns true wrote the text
		const wrote = view.state
			.facet(EditorView.inputHandler)
			.some((h) => h(view, at, at, 'x', () => view.state.update(spec)));
		if (!wrote) view.dispatch(spec);
		return performance.now() - start;
	};
	return { destroy: () => editor.destroy(), type };
}

const EDITORS: Record<string, Mount> = {
	'vim editor': (host, collab) =>
		cm(
			host,
			mountEditor(host, {
				doc: BODY,
				caret: FROM,
				collab,
				paste: PASTE,
				onMode: () => {},
				onExit: () => {}
			})
		),
	'block editor': (host, collab) =>
		cm(host, mountBlockEditor(host, { ...BLOCK, collab, prefix: 0, item: false })),
	'paragraph editor': async (host, collab) => {
		host.style.width = '560px';
		const editor = mountParaEditor(host, { ...BLOCK, collab, measure: measurerOf(host) });
		const type = () => {
			const key = { inputType: 'insertText', data: 'x', bubbles: true, cancelable: true };
			const start = performance.now();
			host.dispatchEvent(new InputEvent('beforeinput', key));
			return performance.now() - start;
		};
		return { destroy: () => editor.destroy(), type };
	},
	'phone editor': (host, collab) =>
		cm(host, mountMobileEditor(host, { collab, paste: PASTE, anchor: FROM }))
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const median = (all: number[]) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)] ?? 0;
const ms = (n: number) => n.toFixed(3).padStart(10);

async function busy(): Promise<number> {
	const { metrics } = await cdp().send('Performance.getMetrics');
	const task = metrics.find((m) => m.name === 'TaskDuration');
	return (task?.value ?? 0) * 1000;
}

/** The main thread's time for one burst, typed by `type` or with the same waits and no input. */
async function burst(type: Typist | null, dispatch: number[]): Promise<number> {
	const before = await busy();
	for (let i = 0; i < BURST; i++) {
		if (type) dispatch.push(type());
		await sleep(4);
	}
	await sleep(100);
	return (await busy()) - before;
}

async function measure(mount: Mount): Promise<{ dispatch: number; all: number }> {
	const ydoc = new Y.Doc();
	const text = ydoc.getText('content');
	text.insert(0, BODY);
	const awareness = new Awareness(ydoc);
	const host = document.createElement('div');
	host.style.height = '600px';
	document.body.append(host);
	const editor = await mount(host, { text, awareness });

	const dispatch: number[] = [];
	const typed: number[] = [];
	const idle: number[] = [];
	for (let round = 0; round < ROUNDS; round++) {
		idle.push(await burst(null, []));
		typed.push(await burst(editor.type, dispatch));
	}
	// The measurement is of input that reached the note.
	expect(text.length).toBe(BODY.length + ROUNDS * BURST);

	editor.destroy();
	awareness.destroy();
	ydoc.destroy();
	host.remove();
	return { dispatch: median(dispatch), all: (median(typed) - median(idle)) / BURST };
}

describe.skipIf(!on)('the main thread', () => {
	it('prints the time for a typed character in each editor', async () => {
		await cdp().send('Performance.enable');
		const lines = [
			`main thread, ms, medians, a typed character, note of ${BODY.length >> 10} KB`,
			`${''.padEnd(16)}  dispatch  all tasks`
		];
		for (const [name, mount] of Object.entries(EDITORS)) {
			const { dispatch, all } = await measure(mount);
			lines.push(`${name.padEnd(16)}${ms(dispatch)} ${ms(all)}`);
		}
		console.log(`\n${lines.join('\n')}\n`);
	}, 120_000);
});
