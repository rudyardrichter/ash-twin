import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';

import { sessionBinding } from './editor-core';

let ydoc: Y.Doc | null = null;
let awareness: Awareness | null = null;

function collabTarget() {
	ydoc = new Y.Doc();
	awareness = new Awareness(ydoc);
	return { text: ydoc.getText('content'), awareness };
}

afterEach(() => {
	awareness?.destroy();
	ydoc?.destroy();
	awareness = null;
	ydoc = null;
});

describe('sessionBinding', () => {
	it('plain arm: CM history serves, no Y.UndoManager', () => {
		const b = sessionBinding();
		expect(b.undoManager).toBeNull();
	});

	it('collab arm: the session-scoped undo home over the live text', () => {
		const target = collabTarget();
		const b = sessionBinding(target);
		target.text.insert(0, 'abc');
		expect(b.undoManager!.canUndo()).toBe(true);
		b.undoManager!.undo();
		expect(target.text.toString()).toBe('');
		b.undoManager!.destroy();
	});

	it('a destroyed manager is detached: edits after the session no longer stack', () => {
		const target = collabTarget();
		const um = sessionBinding(target).undoManager!;
		target.text.insert(0, 'abc');
		um.stopCapturing();
		expect(um.undoStack).toHaveLength(1);
		um.destroy();
		target.text.insert(0, 'xyz');
		expect(um.undoStack).toHaveLength(1);
	});
});
