import '$lib/styles/tokens.css';

import { EditorView } from '@codemirror/view';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it } from 'vitest';

import { mountMobileEditor, type MobileEditorHandle } from './mobile-editor';

let host: HTMLElement;
let editor: MobileEditorHandle | null = null;

function mount(doc: string, anchor = doc.length): EditorView {
	host = document.createElement('div');
	document.body.append(host);
	editor = mountMobileEditor(host, {
		doc,
		anchor,
		paste: { note: () => 'n' },
		onInput: () => {}
	});
	return EditorView.findFromDOM(host)!;
}

const bullets = () => [...host.querySelectorAll<HTMLElement>('.cm-bullet')];
const lines = () => bullets().map((b) => b.closest('.cm-line')!.textContent);

afterEach(() => {
	editor?.destroy();
	editor = null;
	host.remove();
});

describe('the bullets of the phone editor', () => {
	it('draws one for each item that the reader does, at any depth', () => {
		mount('- a\n  - b\n* c\n+ d\n\nend');
		expect(lines()).toEqual(['- a', '  - b', '* c', '+ d']);
	});

	it('draws none for a number, a task, a rule, a code block or a bare dash', () => {
		mount('1. a\n- [ ] b\n- [x] c\n\n---\n\n```\n- d\n```\n\n-e\n\n-\n\nend');
		expect(lines()).toEqual([]);
	});

	it('draws it over the hidden dash, in the same place', () => {
		const v = mount('- a\n\nend');
		const at = () => v.coordsAtPos(2)!.left;
		const drawn = at();
		const [bullet] = bullets();
		const dash = bullet!.querySelector('span') ?? bullet!;
		expect(getComputedStyle(bullet!, '::before').content).toBe('"·"');
		expect(getComputedStyle(dash).webkitTextFillColor).toBe('rgba(0, 0, 0, 0)');
		v.dispatch({ selection: { anchor: 0 } });
		expect(lines()).toEqual([]);
		expect(at()).toBe(drawn);
	});

	it('draws it when the space after the dash is typed', async () => {
		const v = mount('');
		v.focus();
		await userEvent.keyboard('-');
		expect(lines()).toEqual([]);
		await userEvent.keyboard(' ');
		expect(lines()).toEqual(['- ']);
		await userEvent.keyboard('[[ ] ');
		expect(lines()).toEqual([]);
	});
});

describe('one Backspace on the phone', () => {
	it.each([
		['at a bullet', '- a\n- |b', '- a\n|b'],
		['at the first bullet', '- |a', '|a'],
		['at a number', '1. a\n2. |b', '1. a\n|b'],
		['at a number under a bullet', '- a\n2. |b', '- a\n|b'],
		['at a number under a nested bullet', '1. a\n  - b\n2. |c', '1. a\n  - b\n|c'],
		['at a task', '- [x] |a', '|a'],
		['at a nested bullet', '- a\n  - |b', '- a\n- |b'],
		['at a bullet nested by four spaces', '- a\n    - |b', '- a\n- |b'],
		['at a bullet nested twice', '- a\n  - b\n    - |c', '- a\n  - b\n  - |c'],
		['at a nested number', '1. a\n  1. b\n  2. |c', '1. a\n  1. b\n2. |c'],
		['at a bullet in a quote', '> - |a', '> |a'],
		['after text', '- ab|', '- a|'],
		['after a box with no space after it', '- [x]|', '- [x|'],
		['at a dash in a code block', '```\n- |a\n```', '```\n-|a\n```'],
		['at a number that starts a wrapped line', 'in\n1984. |it', 'in\n1984.|it']
	])('%s', async (_, doc, want) => {
		const v = mount(doc.replace('|', ''), doc.indexOf('|'));
		v.focus();
		await userEvent.keyboard('{Backspace}');
		const { head } = v.state.selection.main;
		const text = v.state.doc.toString();
		expect(`${text.slice(0, head)}|${text.slice(head)}`).toBe(want);
	});
});
