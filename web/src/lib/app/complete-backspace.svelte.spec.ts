import { completionStatus, currentCompletions } from '@codemirror/autocomplete';
import { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';

import type { Note } from '$lib/notes/types';
import { wikilinkCompletion } from './complete';

// Vim dispatches every edit as `input.type.compose`, so the library treats a
// desktop backspace as typing and never closes the popup on it.
const VIM_DELETE = 'input.type.compose';

const NOTES: readonly Note[] = ['red barn', 'reed', 'zulu'].map((title, i) => ({
	id: `0000000000000000000000000${i}`,
	title,
	body: '',
	tags: [],
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z'
}));

/** One editor at a time; the popup closes when its view loses focus. */
function editor() {
	const host = document.createElement('div');
	document.body.append(host);
	const view = new EditorView({
		doc: '',
		parent: host,
		extensions: [wikilinkCompletion({ notes: () => NOTES, self: '' })]
	});
	view.focus();
	return {
		view,
		type(text: string) {
			for (const ch of text) {
				const at = view.state.selection.main.head;
				view.dispatch({
					changes: { from: at, insert: ch },
					selection: { anchor: at + 1 },
					userEvent: 'input.type'
				});
			}
		},
		backspace() {
			const at = view.state.selection.main.head;
			view.dispatch({
				changes: { from: at - 1, to: at },
				selection: { anchor: at - 1 },
				userEvent: VIM_DELETE
			});
		},
		cut(from: number, to: number) {
			view.dispatch({ changes: { from, to }, userEvent: VIM_DELETE });
		},
		put(text: string) {
			const at = view.state.selection.main.head;
			view.dispatch({
				changes: { from: at, insert: text },
				selection: { anchor: at + text.length },
				userEvent: VIM_DELETE
			});
		},
		/** Past the library's 100 ms re-query debounce. */
		async settle() {
			await new Promise((r) => setTimeout(r, 200));
		},
		async waitFor(labels: string[]) {
			await vi.waitFor(() =>
				expect(currentCompletions(view.state).map((c) => c.label)).toEqual(labels)
			);
		},
		state() {
			return { status: completionStatus(view.state), n: currentCompletions(view.state).length };
		},
		done() {
			view.destroy();
			host.remove();
		}
	};
}

describe('backspacing out of a `[[`', () => {
	it('closes the popup at the bare pair and stays closed past it', async () => {
		const ed = editor();
		ed.type('[[re');
		await ed.waitFor(['red barn', 'reed']);

		ed.backspace();
		await ed.waitFor(['red barn', 'reed']);

		ed.backspace();
		await ed.settle();
		expect(completionStatus(ed.view.state)).toBeNull();

		for (let i = 0; i < 2; i++) {
			ed.backspace();
			await ed.settle();
			expect(completionStatus(ed.view.state)).toBeNull();
		}
		ed.done();
	});

	it('settles closed when the deletes arrive at key-repeat speed', async () => {
		const ed = editor();
		ed.type('[[re');
		await ed.settle();

		while (ed.view.state.doc.length > 0) {
			ed.backspace();
			await new Promise((r) => setTimeout(r, 30));
		}
		await ed.settle();
		expect(completionStatus(ed.view.state)).toBeNull();
		expect(document.querySelectorAll('.cm-tooltip-autocomplete')).toHaveLength(0);
		ed.done();
	});

	it('closes when the brackets go and the title stays', async () => {
		const ed = editor();
		ed.type('[[re');
		await ed.waitFor(['red barn', 'reed']);

		ed.cut(0, 2);
		await ed.settle();
		expect(ed.view.state.doc.toString()).toBe('re');
		expect(completionStatus(ed.view.state)).toBeNull();
		ed.done();
	});

	it('rebuilds when one insert opens a second pair on the line', async () => {
		const ed = editor();
		ed.type('[[re');
		await ed.waitFor(['red barn', 'reed']);

		// The line ends in an open `[[`, but not the one before `from`;
		// re-filtering in place would accept at the first pair.
		ed.put(' [[zu');
		await ed.waitFor(['zulu']);
		expect(ed.view.state.doc.toString()).toBe('[[re [[zu');
		ed.done();
	});

	it('reopens on the next character typed into the pair', async () => {
		const ed = editor();
		ed.type('[[re');
		await ed.settle();
		ed.backspace();
		ed.backspace();
		await ed.settle();
		expect(completionStatus(ed.view.state)).toBeNull();

		ed.type('z');
		await ed.waitFor(['zulu']);
		ed.done();
	});
});
