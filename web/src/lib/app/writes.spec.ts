import { describe, expect, it, vi } from 'vitest';

import { WriteQueue, type WriteQueueHooks } from './writes';

interface Call {
	key: string;
	value: string;
	settle: (err?: unknown) => void;
}

function gated(hooks?: WriteQueueHooks<string>) {
	const calls: Call[] = [];
	const queue = new WriteQueue<string, string>(
		(key, value) =>
			new Promise<void>((resolve, reject) => {
				calls.push({
					key,
					value,
					settle: (err?: unknown) => (err === undefined ? resolve() : reject(err))
				});
			}),
		hooks
	);
	return { calls, queue };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('WriteQueue', () => {
	it('only sends the newest value queued for a key', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'v1');
		queue.set('a', 'v2');

		const drained = queue.drain();
		await tick();

		expect(calls.map((c) => c.value)).toEqual(['v2']);
		calls[0]!.settle();
		await drained;
		expect(queue.has('a')).toBe(false);
	});

	it('sends the keys in the order they were queued', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'a1');
		queue.set('b', 'b1');

		const drained = queue.drain();
		await tick();
		calls[0]!.settle();
		await tick();
		calls[1]!.settle();
		await drained;

		expect(calls.map((c) => c.key)).toEqual(['a', 'b']);
	});

	it('joins the drain already running instead of starting a second', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'v1');

		const first = queue.drain();
		await tick();
		const second = queue.drain();
		await tick();

		expect(calls).toHaveLength(1);
		expect(queue.busy).toBe(true);
		calls[0]!.settle();
		await Promise.all([first, second]);
		expect(queue.busy).toBe(false);
	});

	it('is only settled with nothing queued and nothing in flight', async () => {
		const { calls, queue } = gated();
		expect(queue.settled).toBe(true);
		queue.set('a', 'v1');
		expect(queue.settled).toBe(false);
		const failed = queue.drain();
		await tick();
		expect(queue.settled).toBe(false);
		calls[0]!.settle(new Error('401'));
		await failed;
		expect(queue.settled).toBe(false);
		const retried = queue.drain();
		await tick();
		calls[1]!.settle();
		await retried;
		expect(queue.settled).toBe(true);
	});

	it('sends an edit made while its own send was in flight', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'v1');
		const drained = queue.drain();
		await tick();

		queue.set('a', 'v2');
		calls[0]!.settle();
		await tick();

		expect(calls.map((c) => c.value)).toEqual(['v1', 'v2']);
		calls[1]!.settle();
		await drained;
		expect(queue.has('a')).toBe(false);
	});

	it('does not retire a value queued after the send that completes', async () => {
		const sent = vi.fn();
		const { calls, queue } = gated({ sent });
		queue.set('a', 'v1');
		const drained = queue.drain();
		await tick();

		queue.set('a', 'v2');
		calls[0]!.settle();
		await tick();

		expect(sent).toHaveBeenCalledWith('a');
		expect(queue.get('a')).toBe('v2');
		calls[1]!.settle();
		await drained;
	});

	it('keeps a failed value queued, and the next drain retries it', async () => {
		const failed = vi.fn();
		const { calls, queue } = gated({ failed });
		queue.set('a', 'v1');
		const first = queue.drain();
		await tick();
		calls[0]!.settle(new Error('offline'));
		await first;

		expect(failed).toHaveBeenCalledWith('a', expect.any(Error));
		expect(queue.get('a')).toBe('v1');
		expect(queue.busy).toBe(false);

		const second = queue.drain();
		await tick();
		expect(calls.map((c) => c.value)).toEqual(['v1', 'v1']);
		calls[1]!.settle();
		await second;
		expect(queue.has('a')).toBe(false);
	});

	it('does not restore a failed value over the edit that superseded it', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'v1');
		const drained = queue.drain();
		await tick();

		queue.set('a', 'v2');
		calls[0]!.settle(new Error('offline'));
		await drained;

		expect(queue.get('a')).toBe('v2');
		expect(calls).toHaveLength(1);
	});

	it('leaves another key’s queued value alone when one key fails', async () => {
		const failed = vi.fn();
		const { calls, queue } = gated({ failed });
		queue.set('a', 'a1');
		const first = queue.drain();
		await tick();

		queue.set('b', 'b1');
		calls[0]!.settle(new Error('offline'));
		await first;

		expect(failed).toHaveBeenCalledTimes(1);
		expect(failed).toHaveBeenCalledWith('a', expect.any(Error));
		expect(queue.get('b')).toBe('b1');
	});

	it('retries a failed key behind the keys the pass never reached', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'a1');
		queue.set('b', 'b1');
		const first = queue.drain();
		await tick();
		calls[0]!.settle(new Error('offline'));
		await first;

		const second = queue.drain();
		await tick();
		expect(calls[1]!.key).toBe('b');
		calls[1]!.settle();
		await tick();
		expect(calls[2]!.key).toBe('a');
		calls[2]!.settle(new Error('offline'));
		await second;

		expect(queue.has('b')).toBe(false);
		expect(queue.get('a')).toBe('a1');
	});

	it('gives up the head when the caller rewrote the key mid-send', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'a1');
		queue.set('b', 'b1');
		const drained = queue.drain();
		await tick();

		queue.set('a', 'a2');
		calls[0]!.settle();
		await tick();

		expect(calls[1]!.key).toBe('b');
		calls[1]!.settle();
		await tick();
		expect(calls[2]!.value).toBe('a2');
		calls[2]!.settle();
		await drained;

		expect(queue.busy).toBe(false);
	});

	it('drains to empty when the caller keeps typing between sends', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'v1');
		const drained = queue.drain();
		await tick();

		queue.set('a', 'v2');
		calls[0]!.settle();
		await tick();
		queue.set('a', 'v3');
		calls[1]!.settle();
		await tick();
		calls[2]!.settle();
		await drained;

		expect(calls.map((c) => c.value)).toEqual(['v1', 'v2', 'v3']);
		expect(queue.busy).toBe(false);
		expect(queue.has('a')).toBe(false);
	});

	it('sends a value set just after a pass finds the queue empty', async () => {
		// The microtask runs after the pass's last empty check and before its
		// promise settles.
		const late = () =>
			queueMicrotask(() => {
				if (calls.length > 1) return;
				queue.set('a', 'v2');
				void queue.drain();
			});
		const { calls, queue } = gated({ sent: late });
		queue.set('a', 'v1');
		void queue.drain();
		await tick();
		calls[0]!.settle();
		await tick();

		expect(calls.map((c) => c.value)).toEqual(['v1', 'v2']);
		calls[1]!.settle();
		await tick();
		expect(queue.settled).toBe(true);
	});

	it('drops a value the caller took on itself', async () => {
		const { calls, queue } = gated();
		queue.set('a', 'v1');
		expect(queue.get('a')).toBe('v1');

		queue.delete('a');
		await queue.drain();

		expect(calls).toEqual([]);
	});
});
