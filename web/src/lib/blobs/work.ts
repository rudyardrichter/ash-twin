import { recordError } from '$lib/report/errors';
import type * as bytes from './bytes';
import type { Where } from './bytes';
import { BLOB_CACHE, BLOB_ROUTE } from './cache';
import { IMAGES_DB } from './images-db';

type Jobs = typeof bytes;
export type Job = keyof Jobs;
type Args<J extends Job> = Jobs[J] extends (w: Where, ...rest: infer A) => unknown ? A : never;
type Result<J extends Job> = Awaited<ReturnType<Jobs[J]>>;

export interface Request {
	id: number;
	job: Job;
	args: unknown[];
}

export type Reply = { id: number; result: unknown } | { id: number; error: string };

interface Call {
	job: Job;
	args: unknown[];
	resolve: (result: unknown) => void;
	reject: (err: unknown) => void;
}

const spawnWorker = (): Worker | null =>
	typeof Worker === 'undefined'
		? null
		: new Worker(new URL('./bytes.worker.ts', import.meta.url), { type: 'module' });

export class Work {
	readonly #spawn: () => Worker | null;
	/** Undefined before the first job, and null when the work runs here. */
	#worker: Worker | null | undefined;
	#next = 0;
	readonly #waiting = new Map<number, Call>();

	constructor(spawn: () => Worker | null = spawnWorker) {
		this.#spawn = spawn;
	}

	async #here(call: Call): Promise<void> {
		const jobs = await import('./bytes');
		const job = jobs[call.job] as (...args: unknown[]) => Promise<unknown>;
		await job(...call.args).then(call.resolve, call.reject);
	}

	/** Bytes that `seal` kept in the worker are lost with it, and the later
	    `keepSealed` then keeps nothing. */
	#failed(err: unknown): void {
		recordError('images: the bytes worker failed, so its work runs on the main thread', err);
		this.#worker?.terminate();
		this.#worker = null;
		const calls = [...this.#waiting.values()];
		this.#waiting.clear();
		for (const call of calls) void this.#here(call);
	}

	#start(): Worker | null {
		try {
			const worker = this.#spawn();
			if (!worker) return null;
			worker.onmessage = ({ data }: MessageEvent<Reply>) => {
				const call = this.#waiting.get(data.id);
				this.#waiting.delete(data.id);
				if (!call) return;
				if ('error' in data) call.reject(new Error(data.error));
				else call.resolve(data.result);
			};
			worker.onerror = (e) => {
				// Uncanceled, the error also reaches the page's `error` event.
				e.preventDefault();
				this.#failed(e.message);
			};
			worker.onmessageerror = () => this.#failed('a message did not arrive');
			return worker;
		} catch (err) {
			recordError('images: no bytes worker, so its work runs on the main thread', err);
			return null;
		}
	}

	run<J extends Job>(job: J, ...args: Args<J>): Promise<Result<J>> {
		const where: Where = { db: IMAGES_DB, cache: BLOB_CACHE, route: BLOB_ROUTE };
		return new Promise<Result<J>>((resolve, reject) => {
			const call: Call = {
				job,
				args: [where, ...args],
				resolve: resolve as (result: unknown) => void,
				reject
			};
			if (this.#worker === undefined) this.#worker = this.#start();
			if (this.#worker === null) return void this.#here(call);
			const id = this.#next++;
			this.#waiting.set(id, call);
			this.#worker.postMessage({ id, job, args: call.args } satisfies Request);
		});
	}
}

const shared = new Work();

export const work: Work['run'] = (job, ...args) => shared.run(job, ...args);
