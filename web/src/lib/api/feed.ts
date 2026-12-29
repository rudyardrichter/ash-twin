// The server sends the corpus cursor when the socket opens, and again each
// time the cursor advances. The one frame that isn't a cursor is `ask`: an
// ask of this person changed or ended.

import { session, track } from '$lib/auth/session.svelte';

export const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export function syncUrl(): string {
	const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
	return `${proto}//${location.host}/sync`;
}

const live = new Set<WebSocket>();
let opens = 0;

/** While this is false, no frame says that an ask changed. */
export const feedOpen = (): boolean => live.size > 0;

/** The frame of an ask that ended between two of these opens was sent to no socket. */
export const feedOpens = (): number => opens;

/** For a page that follows no notes. The socket isn't reopened;
    $lib/keys/ask.ts also reads asks on a timer. */
export function hearAsks(asked: () => void): () => void {
	const ws = new WebSocket(syncUrl());
	ws.onmessage = (e: MessageEvent<string>) => {
		if (e.data === 'ask') asked();
	};
	return () => ws.close();
}

export function follow(moved: (cursor: number) => void, asked?: () => void): () => void {
	let socket: WebSocket | null = null;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let failures = 0;
	let stopped = false;

	// Closing while hidden loses nothing; the server sends the current cursor
	// when the socket reopens. While sign-in is required the upgrade returns 401.
	const away = () => stopped || session.required || document.visibilityState === 'hidden';

	const open = () => {
		clearTimeout(retry);
		if (socket !== null || away()) return;
		const ws = (socket = new WebSocket(syncUrl()));
		ws.onopen = () => {
			if (socket !== ws) return;
			live.add(ws);
			opens++;
		};
		ws.onmessage = (e: MessageEvent<string>) => {
			// each move would cost a pull that returns 401
			if (session.required) return shut();
			failures = 0;
			if (e.data === 'ask') asked?.();
			else if (/^\d+$/.test(e.data)) moved(Number(e.data));
		};
		ws.onclose = () => {
			live.delete(ws);
			if (socket !== ws) return;
			socket = null;
			if (away()) return;
			const wait = BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)];
			failures++;
			retry = setTimeout(open, wait);
		};
	};
	const shut = () => {
		const ws = socket;
		socket = null;
		if (ws) live.delete(ws);
		ws?.close();
	};
	const turned = () => {
		if (document.visibilityState === 'hidden') shut();
		else open();
	};
	document.addEventListener('visibilitychange', turned);
	// a page restored from the back-forward cache shows with no visibilitychange
	window.addEventListener('pageshow', open);
	// reconnects at once on sign-in and on every return from offline
	const untrack = track({ pending: () => false, retry: open });
	open();
	return () => {
		stopped = true;
		document.removeEventListener('visibilitychange', turned);
		window.removeEventListener('pageshow', open);
		untrack();
		clearTimeout(retry);
		shut();
	};
}
