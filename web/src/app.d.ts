declare global {
	namespace App {
		interface PageState {
			/** `true` is the first page of the phone's settings sheet. */
			settings?: true | import('$lib/app/settings').SettingsPage;
		}
	}
}

// Safari-only, and svelte/elements types it on <input> but not <textarea>.
declare module 'svelte/elements' {
	interface HTMLTextareaAttributes {
		autocorrect?: 'on' | 'off';
	}
}

export {};
