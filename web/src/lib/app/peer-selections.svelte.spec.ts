import { EditorView } from '@codemirror/view';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { fakePeer } from '$lib/notes/fake-peers';
import { watchInk } from '$lib/notes/ink';

import { sessionBinding } from './editor-core';

vi.mock('$lib/auth/auth', () => ({ auth: { me: () => Promise.resolve({ user: { id: 'u1' } }) } }));

let view: EditorView | null = null;
let ydoc: Y.Doc | null = null;

function mount(body: string) {
	ydoc = new Y.Doc();
	const text = ydoc.getText('content');
	text.insert(0, body);
	const target = { text, awareness: new Awareness(ydoc) };
	const parent = document.createElement('div');
	document.body.append(parent);
	view = new EditorView({
		parent,
		doc: body,
		extensions: sessionBinding(target).extensions
	});
	return target;
}

const carets = () => [...view!.dom.querySelectorAll<HTMLElement>('.peer-caret')];

afterEach(() => {
	view?.dom.parentElement?.remove();
	view?.destroy();
	ydoc?.destroy();
	view = null;
	ydoc = null;
});

describe('peerSelections', () => {
	it('draws another person in their hue with a name flag', async () => {
		const target = mount('hello world');
		fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' }).moveTo(5);
		await vi.waitFor(() =>
			expect(carets()[0]?.querySelector<HTMLElement>('.peer-flag')?.dataset.name).toBe('ana')
		);
		expect(carets()[0]?.style.getPropertyValue('--peer')).toBe('#ac3973');
	});

	it('draws this user on another device as a caret with no flag, whatever its name', async () => {
		const target = mount('hello world');
		fakePeer(target, { id: 'u1', name: 'someone', color: '#39ac99' }).moveTo(2);
		fakePeer(target, { name: 'another tab', color: '#39ac99' }).moveTo(4);
		await vi.waitFor(() => expect(carets()).toHaveLength(2));
		await new Promise((r) => setTimeout(r, 20));
		for (const caret of carets()) {
			expect(caret.style.getPropertyValue('--peer')).toBe('#39ac99');
			expect(caret.querySelector('.peer-flag')).toBeNull();
		}
	});

	it('draws nobody whose color the server did not stamp', () => {
		const target = mount('hello world');
		fakePeer(target, { id: 'u2', name: 'ana', color: 'var(--electric)' }).moveTo(2);
		expect(carets()).toHaveLength(0);
	});

	it('follows a caret as it moves and drops it when the peer leaves', () => {
		const target = mount('hello world');
		const ana = fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' });
		ana.moveTo(0, 5);
		const washed = view!.dom.querySelector<HTMLElement>('.cm-line span[style*="color-mix"]');
		expect(washed?.textContent).toBe('hello');
		expect(carets()).toHaveLength(1);
		ana.leave();
		expect(carets()).toHaveLength(0);
	});

	it('shows a peer’s fresh typing as drying ink', async () => {
		const target = mount('hello world');
		watchInk(target.text, target.awareness, () => true);
		fakePeer(target, { id: 'u2', name: 'ana', color: '#ac3973' }).type(5, ' there');
		await vi.waitFor(() => {
			const inked: string[] = [];
			CSS.highlights.forEach((h) => h.forEach((r) => inked.push(r.toString())));
			expect(inked).toEqual([' there']);
		});
		const r = [...CSS.highlights.values()][0]!.values().next().value as Range;
		expect(view!.contentDOM.contains(r.startContainer)).toBe(true);
	});

	it('publishes this session’s caret while it has focus', () => {
		const target = mount('hello world');
		view!.focus();
		view!.dispatch({ selection: { anchor: 3 } });
		const cursor = target.awareness.getLocalState()?.cursor as { head: unknown };
		expect(
			Y.createAbsolutePositionFromRelativePosition(
				Y.createRelativePositionFromJSON(cursor.head),
				ydoc!
			)?.index
		).toBe(3);
		view!.destroy();
		expect(target.awareness.getLocalState()?.cursor).toBeNull();
	});
});
