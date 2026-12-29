/**
 * Runs a command under a lock in /tmp, so browser test runs from different
 * worktrees take turns. The cap in vite.config.ts only bounds one run's browsers.
 */
import { spawn } from 'node:child_process';
import lockfile from 'proper-lockfile';

// Not os.tmpdir(); on macOS its path comes from TMPDIR, which differs between a
// terminal and a launchd-started process, so two runs would take two locks.
const TARGET = `/tmp/ashtwin-browser-tests-${process.getuid?.() ?? 'shared'}`;

const OPTS = {
	// `TARGET` is never created, and realpath requires an existing file.
	realpath: false,
	// The holder updates the lock's mtime every `update` ms, so the lock only
	// goes stale after its process stops. That makes `forever` retries safe.
	stale: 20_000,
	update: 5_000,
	retries: { forever: true, minTimeout: 200, maxTimeout: 1_000, factor: 1.5 },
	// The default throws; a run that loses the lock should still finish.
	onCompromised: (err) => console.error(`with-browser-lock: lock compromised: ${err.message}`)
};

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd) {
	console.error('usage: node scripts/with-browser-lock.mjs <command> [args...]');
	process.exit(2);
}

if (await lockfile.check(TARGET, OPTS).catch(() => false)) {
	console.error('with-browser-lock: another browser test run is active, waiting...');
}
const release = await lockfile.lock(TARGET, OPTS);

// Last resort only. The child's exit handler releases the lock on every ordinary
// path; that release is async, and an 'exit' listener can't wait for it.
process.on('exit', () => {
	try {
		lockfile.unlockSync(TARGET, OPTS);
	} catch {
		/* already released */
	}
});

const child = spawn(cmd, rest, { stdio: 'inherit', shell: false });

// Forward rather than exit; releasing while the child runs would let the next
// run start while this one's browsers are still open.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
	process.on(sig, () => child.kill(sig));
}

child.on('error', (err) => {
	console.error(`with-browser-lock: cannot run ${cmd}: ${err.message}`);
	process.exit(1);
});
child.on('exit', async (code, signal) => {
	// eslint-disable-next-line no-restricted-syntax -- a node script has no notice surface to import
	await release().catch(() => {});
	process.exit(signal ? 1 : (code ?? 1));
});
