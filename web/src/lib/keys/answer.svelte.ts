import { notifyError, notifySuccess } from '$lib/haptics';

import { answerAsk, ASK_LINES, closeAnswer, shareKey, watchAnswer, type AnswerShown } from './ask';
import type { Ask } from './state.svelte';

export class AnswerField {
	shown = $state.raw<AnswerShown>({ is: 'typing', line: null });
	/** The list took the version. It stays true when a later ask changes `shown`. */
	sent = $state(false);
	#digits = $state('');
	#tried = $state('');
	#busy = false;
	readonly #ask: () => Ask | null;
	readonly #stop: () => void;

	/** `ask` gives the ask to answer at each try; after three wrong tries the
	    other device has a new one. */
	constructor(ask: () => Ask | null) {
		this.#ask = ask;
		this.#stop = watchAnswer((shown) => {
			this.shown = shown;
			if (shown.is === 'typing' && shown.line === ASK_LINES.mismatch) void notifyError();
			if (shown.is === 'sent') {
				this.sent = true;
				void notifySuccess();
			}
			this.#answer();
		});
	}

	get digits(): string {
		return this.#digits;
	}

	type = (typed: string): void => {
		this.#digits = typed;
		if (typed.length < 6) this.#tried = '';
		this.#answer();
	};

	/** The digits can change while the other device checks an answer. They're
	    tried when it has refused that answer. */
	#answer(): void {
		const digits = this.#digits;
		const ready = !this.#busy && this.shown.is === 'typing' && digits.length === 6;
		if (!ready || digits === this.#tried) return;
		this.#tried = digits;
		this.#busy = true;
		void answerAsk(this.#ask(), digits).finally(() => {
			this.#busy = false;
			this.#answer();
		});
	}

	get answers(): boolean {
		return this.sent || this.shown.is !== 'typing' || this.#ask() !== null;
	}

	get line(): string | null {
		return 'line' in this.shown ? this.shown.line : null;
	}

	get wrong(): boolean {
		const tried = this.#digits.length === 6 && this.#digits === this.#tried;
		return tried && this.line === ASK_LINES.mismatch;
	}

	get canShare(): boolean {
		return this.shown.is === 'verified';
	}

	share = (): void => void shareKey();

	close(): void {
		this.#stop();
		closeAnswer();
	}
}
