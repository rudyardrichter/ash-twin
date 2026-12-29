import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { TestProject } from 'vitest/node';

declare module 'vitest' {
	export interface ProvidedContext {
		url: string;
	}
}

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const STACK = path.join(ROOT, 'scripts/dev/stack.sh');
// The teardown stops this instance, so never take it from an inherited ASHTWIN_DEV_INSTANCE.
const INSTANCE = 'smoke';
const env = {
	...process.env,
	ASHTWIN_DEV_INSTANCE: INSTANCE,
	ASHTWIN_DEV_WEB: 'build',
	DEV_AUTH: '0'
};

function stack(cmd: string) {
	execFileSync(STACK, [cmd], { env, stdio: 'inherit' });
}

export default function setup(project: TestProject) {
	const given = process.env.ASHTWIN_SMOKE_URL;
	if (given) {
		project.provide('url', given.replace(/\/$/, ''));
		return;
	}
	try {
		stack('start');
	} catch (err) {
		if ((err as { status?: number }).status === 75)
			throw new Error(
				`BLOCKED: stack.sh start refused (exit 75). Queue the run with \`ASHTWIN_DEV_INSTANCE=${INSTANCE} scripts/dev/stack.sh wait\`, then run it again.`,
				{ cause: err }
			);
		// a start that failed after launching the server leaves it running
		stack('stop');
		throw err;
	}
	const ports = fs.readFileSync(path.join(ROOT, '.dev/instances', INSTANCE, 'ports.env'), 'utf8');
	const port = ports.match(/^WEB_PORT=(\d+)$/m)?.[1];
	if (!port) throw new Error(`no WEB_PORT in instance ${INSTANCE}'s ports.env`);
	project.provide('url', `http://127.0.0.1:${port}`);
	return () => stack('stop');
}
