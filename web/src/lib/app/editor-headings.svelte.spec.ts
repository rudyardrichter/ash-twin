import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';

import { headingSizes, markdownBase } from './editor-core';

let view: EditorView | null = null;

function mount(doc: string): EditorView {
	view = new EditorView({
		parent: document.body,
		state: EditorState.create({ doc, extensions: [markdownBase(), headingSizes] })
	});
	return view;
}

const lines = (v: EditorView) =>
	[...v.contentDOM.querySelectorAll('.cm-line')].map((l) => {
		const level = /cm-h([1-6])/.exec(l.className)?.[1];
		return `${level && l.classList.contains('cm-h') ? `h${level} ` : ''}${l.textContent}`;
	});

afterEach(() => {
	view?.destroy();
	view = null;
});

describe('the heading lines of an editor', () => {
	it('marks each heading with its level, and keeps its # marks', () => {
		const v = mount('# One\ntext\n### Three\n###### Six');
		expect(lines(v)).toEqual(['h1 # One', 'text', 'h3 ### Three', 'h6 ###### Six']);
	});

	it('marks no line that the reader does not draw as a heading', () => {
		const v = mount('#\n#tag\n   # indented\n```\n# fenced\n```\n####### seven');
		expect(lines(v).filter((l) => /^h\d /.test(l))).toEqual([]);
	});

	it('follows the marks as they are typed', () => {
		const v = mount('#');
		expect(lines(v)).toEqual(['#']);
		v.dispatch({ changes: { from: 1, insert: ' a' } });
		expect(lines(v)).toEqual(['h1 # a']);
		v.dispatch({ changes: { from: 0, insert: '#' } });
		expect(lines(v)).toEqual(['h2 ## a']);
		v.dispatch({ changes: { from: 0, to: 3 } });
		expect(lines(v)).toEqual(['a']);
	});
});
