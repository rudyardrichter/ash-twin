import { describe, expect, it, vi } from 'vitest';

import { makeCorpus } from '$lib/bench/corpus';
import { buildWordIndex, workerBuild } from './word-index';

describe('workerBuild', () => {
	const notes = [
		...makeCorpus(300),
		{ id: 'x', title: 'Café 한국어', body: 'naïve ', updated_at: '' }
	];

	it('builds the same base in the worker as on this thread', async () => {
		const error = vi.spyOn(console, 'error');
		const build = workerBuild();
		const base = await build(notes);
		expect(base).toEqual(buildWordIndex(notes));
		expect(await build(notes.slice(0, 10))).toEqual(buildWordIndex(notes.slice(0, 10)));
		expect(error).not.toHaveBeenCalled();
		error.mockRestore();
	});

	it('builds on this thread for good once the worker cannot start', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const spawn = vi.fn((): Worker => {
			throw new Error('no worker');
		});
		const build = workerBuild(spawn);
		expect(await build(notes)).toEqual(buildWordIndex(notes));
		expect(await build(notes)).toEqual(buildWordIndex(notes));
		expect(spawn).toHaveBeenCalledOnce();
		expect(error).toHaveBeenCalledOnce();
		error.mockRestore();
	});

	for (const [name, source] of [
		['throws as it starts', 'throw new Error("broken worker")'],
		['answers with an error', 'onmessage = (e) => postMessage({ id: e.data.id, error: "boom" })']
	]) {
		it(`builds on this thread for good when the worker ${name}`, async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const script = URL.createObjectURL(new Blob([source!], { type: 'text/javascript' }));
			const spawn = vi.fn(() => new Worker(script));
			const build = workerBuild(spawn);
			expect(await build(notes)).toEqual(buildWordIndex(notes));
			expect(await build(notes)).toEqual(buildWordIndex(notes));
			expect(spawn).toHaveBeenCalledOnce();
			expect(error).toHaveBeenCalledOnce();
			error.mockRestore();
			URL.revokeObjectURL(script);
		});
	}
});
