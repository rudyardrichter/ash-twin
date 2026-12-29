// Until the awareness map has another client, a Together is one listener and
// nothing else: no module load, no DOM, no animation frame.

import type { NoteDocHandle } from './docs-chunk';
import type { Peer } from './presence';
import type { ReaderPresence, ReaderView } from './reader-presence';

/** Whom a reader is following, for the mode line. */
export const followed = $state<{ name: string | null }>({ name: null });

/** Stops the one reader that follows now. */
let leader: (() => void) | null = null;

export class Together {
	/** The other people here by name, once each, in the order they came. */
	here = $state.raw<string[]>([]);
	following = $state.raw<Peer | null>(null);
	#live: ReaderPresence | null = null;
	#gone = false;
	#unwatch = () => {};
	#stop = () => this.#live?.unfollow();

	constructor(handle: NoteDocHandle, view: () => ReaderView | null) {
		void handle.whenReady.then(({ content, awareness }) => {
			if (this.#gone) return;
			const check = () => {
				if (awareness.getStates().size < 2) return;
				this.#unwatch();
				void import('./reader-presence').then(({ readerPresence }) => {
					if (this.#gone) return;
					this.#live = readerPresence({
						text: content,
						awareness,
						view,
						onPeers: (peers) => this.#seen(peers),
						onUnfollow: () => this.#unfollowed(),
						onPick: (peer) => this.toggle(peer)
					});
				});
			};
			awareness.on('change', check);
			this.#unwatch = () => awareness.off('change', check);
			check();
		});
	}

	#seen(peers: Peer[]) {
		const all = peers.filter((p) => !p.own).map((p) => p.name);
		const names = all.filter((n, i) => all.indexOf(n) === i);
		if (names.length !== this.here.length || names.some((n, i) => n !== this.here[i]))
			this.here = names;
	}

	#unfollowed() {
		this.following = null;
		if (leader !== this.#stop) return;
		leader = null;
		followed.name = null;
	}

	/** Redraw after the reader re-rendered. */
	refresh() {
		this.#live?.refresh();
	}

	toggle(peer: Peer) {
		if (this.following?.name === peer.name) {
			this.#live?.unfollow();
			return;
		}
		if (leader !== this.#stop) leader?.();
		this.#live?.follow(peer.id);
		leader = this.#stop;
		this.following = peer;
		followed.name = peer.name;
	}

	destroy() {
		this.#gone = true;
		this.#unwatch();
		this.#live?.destroy();
	}
}
