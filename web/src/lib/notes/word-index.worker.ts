/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />

import { buildWordIndex, transferables, type BuildReply, type BuildRequest } from './word-index';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data }: MessageEvent<BuildRequest>) => {
	try {
		const notes = data.titles.map((title, i) => ({ title, body: data.bodies[i] ?? '' }));
		const base = buildWordIndex(notes);
		scope.postMessage({ id: data.id, base } satisfies BuildReply, transferables(base));
	} catch (err) {
		scope.postMessage({ id: data.id, error: String(err) } satisfies BuildReply);
	}
};
