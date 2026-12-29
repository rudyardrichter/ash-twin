/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />

import * as bytes from './bytes';
import type { Reply, Request } from './work';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data }: MessageEvent<Request>) => {
	const job = bytes[data.job] as (...args: unknown[]) => Promise<unknown>;
	job(...data.args).then(
		(result) => scope.postMessage({ id: data.id, result } satisfies Reply),
		(err: unknown) => scope.postMessage({ id: data.id, error: String(err) } satisfies Reply)
	);
};
