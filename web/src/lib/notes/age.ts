/** '10:30' if edited today, else '3d', '2026-07-25'. */
export function age(iso: string, now = Date.now()): string {
	return ageSince(now)(Date.parse(iso));
}

export function ageSince(now = Date.now()): (t: number) => string {
	const today = new Date(now);
	const year = today.getFullYear();
	const month = today.getMonth();
	const date = today.getDate();
	const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
	const todayStart = startOfDay(today);
	return (t) => {
		const then = new Date(t);
		// the same local calendar day, not the last 24h
		if (then.getFullYear() === year && then.getMonth() === month && then.getDate() === date)
			return `${two(then.getHours())}:${two(then.getMinutes())}`;
		// round (not floor) keeps a 23/25h DST day at one.
		const days = Math.round((todayStart - startOfDay(then)) / 86_400_000);
		// a device whose clock runs fast can stamp a time after `now`
		if (days <= 0) return '0d';
		if (days < 7) return days + 'd';
		return ymd(then);
	};
}

const two = (n: number) => String(n).padStart(2, '0');

function ymd(d: Date): string {
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

export function day(iso: string): string {
	return ymd(new Date(iso));
}

export function stamp(iso: string): string {
	const d = new Date(iso);
	return `${ymd(d)}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}
