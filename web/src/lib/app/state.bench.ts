// A keystroke's time should stay flat as notes grow.

import { bench, describe } from 'vitest';

import { makeCorpus } from '$lib/bench/corpus';
import { notes } from '$lib/notes/store.svelte';
import { Grammar } from './grammar.svelte';
import { handleKeydown } from './keys';
import { prefs } from './prefs.svelte';
import { app } from './state.svelte';

const arm = () => true;

describe('grammar', () => {
	const g = new Grammar();
	bench('feed/motion/1', () => {
		g.feed('j', arm);
	});
	bench('feed/counted_operate/1', () => {
		g.feed('2', arm);
		g.feed('d', arm);
		g.feed('3', arm);
		g.feed('w', arm);
	});
	bench('feed/abort/1', () => {
		g.feed('d', arm);
		g.feed('u', arm);
	});
});

/** `handleKeydown` tests its target with `instanceof Element`, and node has
    no `Element`. */
class Target {
	matches = () => false;
	closest = () => null;
}
(globalThis as { Element?: unknown }).Element ??= Target;

function press(key: string) {
	handleKeydown({
		key,
		target: new Target(),
		preventDefault: () => {},
		metaKey: false,
		ctrlKey: false,
		altKey: false,
		shiftKey: false,
		isComposing: false
	} as unknown as KeyboardEvent);
}

describe('keys', () => {
	// With Vim keys off, the default, `j`, `d` and `u` reach no command.
	prefs.vim = 'on';
	// In node the store's relative REST URLs can't resolve.
	notes.update = async (id) => notes.byId(id)!;

	for (const n of [100, 1_000, 10_000]) {
		const corpus = makeCorpus(n);
		const note = corpus[Math.floor(n / 2)]!;
		const body = note.body;
		// The describe factory runs once, at collection, so installing the corpus
		// here instead of in setup would leave every bench on the last corpus.
		const install = () => {
			notes.all = corpus;
			app.panes = [{ type: 'note', id: note.id, cur: 0, closed: [] }];
			app.focus = 0;
		};

		bench(
			`walk/${n}`,
			() => {
				press('j');
				press('j');
				press('k');
				press('k');
			},
			{ setup: install }
		);

		bench(
			`dd_undo/${n}`,
			() => {
				press('d');
				press('d');
				press('u');
			},
			{ setup: install }
		);

		bench(
			`paste_undo/${n}`,
			() => {
				press('y');
				press('y');
				press('p');
				press('u');
			},
			{
				setup: install,
				teardown: () => {
					// in case u didn't restore the note; drift would skew later benches
					notes.patchLocal(note.id, body, 'copy');
				}
			}
		);
	}
});

describe('follow', () => {
	notes.update = async (id) => notes.byId(id)!;

	for (const kb of [1, 100]) {
		const para = 'garden ledger harbor sketch lantern timber meadow cipher anchor violet.';
		const count = Math.max(4, Math.ceil((kb * 1024) / (para.length + 2)));
		const paras = Array.from({ length: count }, (_, i) => `${para} ${i}`);
		const open = count >> 1;
		const head = paras.slice(0, open).join('\n\n') + '\n\n';
		const tail = '\n\n' + paras.slice(open + 1).join('\n\n');
		const typed = `${paras[open]} typed`;
		const note = { ...makeCorpus(1)[0]!, body: head + paras[open] + tail };
		// More bodies than the parser's memo keeps, so each peer's edit parses.
		const peers = Array.from({ length: 32 }, (_, i) => `peer ${i}\n\n${head}`);
		let at = head.length;
		let turn = 0;

		const install = () => {
			notes.all = [{ ...note }];
			const pane = { type: 'note' as const, id: note.id, cur: 0, closed: [] };
			app.panes = [pane];
			app.focus = 0;
			at = head.length;
			app.editBlock(app.panes[0] as typeof pane, open * 2, at);
			app.lendBuffer(app.panes[0]!, () => typed, {
				bound: true,
				range: () => [at, at + typed.length, at + typed.length, false]
			});
			notes.patchLocal(note.id, head + typed + tail, 'edit');
		};
		const teardown = () => app.exitEditor(null);

		bench(`own/${kb}kb`, () => app.followDoc(note.id), { setup: install, teardown });

		bench(
			`peer/${kb}kb`,
			() => {
				const above = peers[turn++ % peers.length]!;
				at = above.length;
				notes.patchLocal(note.id, above + typed + tail, 'edit');
				app.followDoc(note.id);
			},
			{ setup: install, teardown }
		);
	}
});
