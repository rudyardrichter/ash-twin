/**
 * Svelte's Spring stiffness and damping are between 0 and 1, not
 * framer-motion-style physical constants.
 */
import { Spring, prefersReducedMotion } from 'svelte/motion';

export const springs = {
	/** Small UI: toggles, buttons, chips. */
	snappy: { stiffness: 0.25, damping: 0.85 },
	/** Large surfaces: sheets, drawers, cards. */
	sheet: { stiffness: 0.15, damping: 0.9 },
	/** Playful accents only (reactions, badges); it overshoots visibly. */
	bouncy: { stiffness: 0.2, damping: 0.5 }
} as const;

export type SpringPreset = { stiffness: number; damping: number };

/** Use this rather than `new Spring`; it settles near-instantly under reduced motion. */
export function uiSpring(initial: number, preset: SpringPreset = springs.snappy): Spring<number> {
	return prefersReducedMotion.current
		? new Spring(initial, { stiffness: 1, damping: 1 })
		: new Spring(initial, preset);
}
