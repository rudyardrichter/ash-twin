import { app } from './state.svelte';
import { HELP, tour, type TourSurface } from './tour.svelte';

export const deskWalk: TourSurface = {
	tick: (id, item) => app.tickBox(id, item.line),
	busy: (id) => app.insert?.on === 'note' && app.insert.pane.id === id,
	show: (id) => app.openNote(id)
};

export function watchHelp(): () => void {
	return $effect.root(() => {
		$effect(() => {
			if (app.overlay === 'help') tour.did(HELP);
		});
	});
}
