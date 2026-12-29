// Tests only.

import {
	applyAwarenessUpdate,
	Awareness,
	encodeAwarenessUpdate,
	removeAwarenessStates
} from 'y-protocols/awareness';
import * as Y from 'yjs';

export interface FakePeer {
	readonly id: number;
	readonly text: Y.Text;
	moveTo(index: number, to?: number): void;
	set(field: string, value: unknown): void;
	type(index: number, chunk: string): void;
	leave(): void;
}

export function fakePeer(
	target: { text: Y.Text; awareness: Awareness },
	user: { id?: string; name: string; color: string }
): FakePeer {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, Y.encodeStateAsUpdate(target.text.doc!));
	const text = doc.getText('content');
	const aw = new Awareness(doc);
	const send = () =>
		applyAwarenessUpdate(target.awareness, encodeAwarenessUpdate(aw, [aw.clientID]), 'remote');
	aw.setLocalStateField('user', user);
	send();
	return {
		id: aw.clientID,
		text,
		moveTo(index, to = index) {
			aw.setLocalStateField('cursor', {
				anchor: Y.createRelativePositionFromTypeIndex(text, index),
				head: Y.createRelativePositionFromTypeIndex(text, to)
			});
			send();
		},
		set(field, value) {
			aw.setLocalStateField(field, value);
			send();
		},
		type(index, chunk) {
			const before = Y.encodeStateVector(target.text.doc!);
			text.insert(index, chunk);
			Y.applyUpdate(target.text.doc!, Y.encodeStateAsUpdate(doc, before), 'remote');
		},
		leave() {
			removeAwarenessStates(aw, [aw.clientID], 'leave');
			send();
			aw.destroy();
			doc.destroy();
		}
	};
}
