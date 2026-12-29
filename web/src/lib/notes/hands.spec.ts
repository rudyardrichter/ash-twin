import * as decoding from 'lib0/decoding';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import fixture from './hands-frame.json';
import { HandMap, readHands } from './hands';

const MESSAGE_HANDS = 67;

function fixtureFrame(): decoding.Decoder {
	const bytes = Uint8Array.from(fixture.frame.match(/../g)!, (byte) => parseInt(byte, 16));
	const decoder = decoding.createDecoder(bytes);
	expect(decoding.readVarUint(decoder)).toBe(MESSAGE_HANDS);
	return decoder;
}

describe('the hands frame', () => {
	it('decodes the shared fixture into its rows', () => {
		const decoder = fixtureFrame();
		expect(readHands(decoder)).toEqual(fixture.rows);
		expect(decoding.hasContent(decoder)).toBe(false);
	});
});

describe('the hand map', () => {
	const ydoc = new Y.Doc();
	const at = 1793404800;

	it('applies its four rules in order', () => {
		const hands = new HandMap();
		hands.hold([1, 2, ydoc.clientID]);
		hands.hear([{ client: 2, user: 'u-bob', at }]);
		expect(hands.of(2, ydoc, 'u-ada')).toEqual({ kind: 'guest', user: 'u-bob', at });
		expect(hands.of(1, ydoc, 'u-ada')).toEqual({ kind: 'owner' });
		expect(hands.of(ydoc.clientID, ydoc, 'u-ada')).toEqual({ kind: 'owner' });
		expect(hands.of(3, ydoc, 'u-ada')).toBeNull();
		expect(new HandMap().of(ydoc.clientID, ydoc, 'u-ada')).toEqual({ kind: 'viewer' });
	});

	it('lets a guest row win over the held set, whichever comes first', () => {
		const hands = new HandMap();
		hands.hear([{ client: 5, user: 'u-bob', at }]);
		hands.hold([5]);
		expect(hands.of(5, ydoc, 'u-ada')).toEqual({ kind: 'guest', user: 'u-bob', at });
	});

	it('gives an owner row no date, and answers the users a frame names', () => {
		const hands = new HandMap();
		const rows = [
			{ client: 1, user: 'u-ada', at },
			{ client: 2, user: 'u-bob', at },
			{ client: 3, user: 'u-bob', at }
		];
		expect(hands.hear(rows)).toEqual(new Set(['u-ada', 'u-bob']));
		expect(hands.of(1, ydoc, 'u-ada')).toEqual({ kind: 'owner' });
		expect(hands.of(3, ydoc, 'u-ada')).toEqual({ kind: 'guest', user: 'u-bob', at });
	});

	it('names the right user while the owner is unknown, and the owner once known', () => {
		const hands = new HandMap();
		hands.hear([{ client: 1, user: 'u-ada', at }]);
		expect(hands.of(1, ydoc, null)).toEqual({ kind: 'guest', user: 'u-ada', at });
		expect(hands.of(1, ydoc, 'u-ada')).toEqual({ kind: 'owner' });
	});

	it('keeps the first row for an id', () => {
		const hands = new HandMap();
		hands.hear([{ client: 2, user: 'u-bob', at }]);
		hands.hear([{ client: 2, user: 'u-cara', at: at + 1 }]);
		expect(hands.of(2, ydoc, 'u-ada')).toEqual({ kind: 'guest', user: 'u-bob', at });
	});

	it('reads the client id of the doc at each lookup', () => {
		const doc = new Y.Doc();
		const hands = new HandMap();
		const first = doc.clientID;
		doc.clientID = first + 1;
		expect(hands.of(first, doc, 'u-ada')).toBeNull();
		expect(hands.of(first + 1, doc, 'u-ada')).toEqual({ kind: 'viewer' });
	});
});
