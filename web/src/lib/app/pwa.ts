// A new version waits until no page runs the old one, so a deploy doesn't
// reload a live page, unless the server has rejected that page's sync.
//
// The reload is safe only while capture flushes on pagehide, docs are kept in
// y-indexeddb, and the desktop URL encodes the pane stack.

import { dev } from '$app/environment';
import { dropRejection } from './errors';

const AHEAD_CHECK_GAP_MS = 10_000;

let ahead: (() => void) | null = null;

/** Call when the server rejects this code's sync. From then on a new worker
    is taken as soon as it installs; with none, the page doesn't reload. */
export function serverAhead(): void {
	ahead?.();
}

/** Reloads the page into the newest version that has installed. */
export async function reloadToNewest(): Promise<void> {
	const sw = navigator.serviceWorker as ServiceWorkerContainer | undefined;
	const waiting = (await sw?.getRegistration())?.waiting;
	if (sw && waiting) {
		sw.addEventListener('controllerchange', () => location.reload(), { once: true });
		waiting.postMessage('SKIP_WAITING');
	} else location.reload();
}

export function initPwa() {
	if (dev || !('serviceWorker' in navigator)) return;

	const sw = navigator.serviceWorker;
	const hadController = Boolean(sw.controller);
	let claimed = false;
	let refused = false;
	sw.addEventListener('controllerchange', () => {
		// A first install claims a page that loaded from the network, so it doesn't
		// require a reload, unless the server has rejected the page's sync.
		if (hadController || claimed || refused) location.reload();
		claimed = true;
	});

	const takeIfRefused = (worker: ServiceWorker | null) => {
		if (refused && worker?.state === 'installed') worker.postMessage('SKIP_WAITING');
	};
	// Handler properties, because each check sets them again on the same objects.
	const watchInstall = ({ installing }: ServiceWorkerRegistration) => {
		if (installing) installing.onstatechange = () => takeIfRefused(installing);
	};

	// The browser only checks on a page load, and a resumed app can go days
	// without one.
	const checkForUpdate = async () => {
		const reg = await sw.register('/service-worker.js');
		// A worker the launch navigation already started installing fires
		// no updatefound here.
		watchInstall(reg);
		reg.onupdatefound = () => watchInstall(reg);
		await reg.update().catch(dropRejection('update check; the next resume checks again'));
		// The server can reject the waiting version too, so a newer one that is
		// installing goes first.
		if (reg.installing) return;
		takeIfRefused(reg.waiting);
		// The worker that claimed this page can be newer than the page's code.
		if (refused && claimed && !reg.waiting) location.reload();
	};
	const check = () =>
		void checkForUpdate().catch(dropRejection('registering; the next resume tries again'));

	check();
	let checked = -Infinity;
	ahead = () => {
		refused = true;
		if (Date.now() - checked < AHEAD_CHECK_GAP_MS) return;
		checked = Date.now();
		check();
	};
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') check();
	});
	window.addEventListener('pageshow', (e) => {
		if (e.persisted) check();
	});
}
