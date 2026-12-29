// Browser mode, for a real `Response` and its stream.

import { afterEach, describe, expect, it } from 'vitest';

import { ApiError, postLog, pullLog, Unanswered } from './client';

const real = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = real;
});

const answers = (res: () => Response) => {
	globalThis.fetch = async () => res();
};

/** A body that the link drops after its first bytes. */
function cut(): Response {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"seq": 4, "entr'));
			controller.error(new TypeError('network error'));
		}
	});
	return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('an answer of a log route whose body does not arrive whole', () => {
	it('is no answer for a pull, which the transport then makes again', async () => {
		answers(cut);
		await expect(pullLog('n1', -1, null)).rejects.toBeInstanceOf(Unanswered);
	});

	it('is no answer for a post', async () => {
		answers(cut);
		await expect(postLog('n1', { blob: 'AA==', edit: true })).rejects.toBeInstanceOf(Unanswered);
	});

	it('is no answer when a proxy sends a page in place of JSON', async () => {
		answers(() => new Response('<html>sign in to the network</html>', { status: 200 }));
		await expect(pullLog('n1', -1, null)).rejects.toBeInstanceOf(Unanswered);
	});

	it('is still the server\u2019s status for a refusal', async () => {
		answers(() => new Response('{"error": "the note is not encrypted"}', { status: 423 }));
		await expect(pullLog('n1', -1, null)).rejects.toBeInstanceOf(ApiError);
	});
});
