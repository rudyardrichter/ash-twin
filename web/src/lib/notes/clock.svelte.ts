let day = $state(dayOf(Date.now()));
let polling = false;

function dayOf(t: number): string {
	const d = new Date(t);
	return `${d.toDateString()} ${d.getTimezoneOffset()}`;
}

/** `Date.now()`, read so that a derived calling it runs again when the local
    day or time zone changes. Keep the minute poll; a timer set for midnight
    stops counting while the machine sleeps. */
export function now(): number {
	if (!polling) {
		polling = true;
		setInterval(() => (day = dayOf(Date.now())), 60_000);
	}
	void day;
	return Date.now();
}
