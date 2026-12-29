export function stopElement(target: Element): HTMLElement | null {
	// `data-stop` is never on an `<li>`.
	const el = target.closest('[data-stop]') ?? target.closest('li')?.querySelector(':scope > .lt');
	return el instanceof HTMLElement ? el : null;
}

export function clickedStop(target: Element): number | null {
	// Number(null) is 0, so an unguarded parse would put the cursor on the first stop.
	const raw = stopElement(target)?.getAttribute('data-stop');
	const n = raw ? Number(raw) : NaN;
	return Number.isInteger(n) ? n : null;
}
