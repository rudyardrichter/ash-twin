// The same note can be open in several panes, so footnote targets are data
// attributes looked up under the pane's root, never global ids.

export type FootnoteEnd = 'fnref' | 'fndef';

/** The caller provides the `.fnflash` animation. */
export function jumpFootnote(
	root: HTMLElement | null,
	attr: FootnoteEnd,
	label: string,
	opts: { flash?: boolean } = {}
): void {
	const el = root?.querySelector<HTMLElement>(`[data-${attr}="${CSS.escape(label)}"]`);
	if (!el) return;
	const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	el.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
	if (opts.flash) {
		el.classList.remove('fnflash');
		// forces a reflow so the animation restarts
		void el.offsetWidth;
		el.classList.add('fnflash');
	}
}
