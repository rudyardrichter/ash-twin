import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const INSTANCE = process.env.ASHTWIN_DEV_INSTANCE ?? '';
if (!/^[A-Za-z0-9-]*$/.test(INSTANCE)) {
	console.error('ASHTWIN_DEV_INSTANCE may only hold letters, digits and dashes');
	process.exit(1);
}
export const DEV = path.join(ROOT, '.dev', ...(INSTANCE ? ['instances', INSTANCE] : []));

export const WHERE = INSTANCE ? `instance ${INSTANCE}` : 'the default instance';

export function readPorts() {
	const file = path.join(DEV, 'ports.env');
	if (!fs.existsSync(file)) return null;
	const lines = fs.readFileSync(file, 'utf8').matchAll(/^(\w+)=(\d+)$/gm);
	return Object.fromEntries([...lines].map(([, name, port]) => [name, Number(port)]));
}

export function needPorts() {
	const ports = readPorts();
	if (ports) return ports;
	console.error(`${WHERE} has no ports.env: start its stack first`);
	process.exit(1);
}
