#!/usr/bin/env node
//   node session.mjs with <dev dir> <handle> <command> [arg]...
//                 run the command with DEV_COOKIE set to the session's cookie
//
// The session is deleted when this process exits, so Settings doesn't list it.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function openSession(dev, handle) {
	const file = path.join(dev, 'auth.db');
	if (!existsSync(file)) throw new Error(`${file} doesn't exist: start the stack with DEV_AUTH=1 first`);
	const emit = process.emitWarning;
	process.emitWarning = () => {};
	const { DatabaseSync } = await import('node:sqlite');
	process.emitWarning = emit;

	const db = new DatabaseSync(file);
	db.exec('PRAGMA busy_timeout = 5000');
	const user = db.prepare('SELECT id FROM auth_users WHERE handle = ? AND disabled_at IS NULL').get(handle);
	if (!user) throw new Error(`${handle} isn't a user of this stack`);
	const id = randomUUID();
	const secret = randomBytes(32).toString('base64url');
	const now = Date.now();
	db.prepare(
		`INSERT INTO auth_sessions (id, secret_hash, user_id, label, created_at, last_seen_at)
		 VALUES (?, ?, ?, 'dev-ui script', ?, ?)`
	).run(id, createHash('sha256').update(secret).digest('hex'), user.id, now, now);
	process.on('exit', () => {
		try {
			db.prepare('DELETE FROM auth_sessions WHERE id = ?').run(id);
		} catch (e) {
			console.error(`session.mjs: session ${id} is still in auth.db: ${e.message}`);
		}
	});
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));
	return `apert-session=${secret}`;
}

if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [mode, dev, handle, command, ...args] = process.argv.slice(2);
	if (mode !== 'with' || !command) {
		console.error('usage: session.mjs with <dev dir> <handle> <command> [arg]...');
		process.exit(2);
	}
	const DEV_COOKIE = await openSession(dev, handle);
	const run = spawnSync(command, args, { stdio: 'inherit', env: { ...process.env, DEV_COOKIE } });
	if (run.error) console.error(`session.mjs: ${run.error.message}`);
	process.exit(run.status ?? 1);
}
