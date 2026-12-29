const SIGN_IN_PAGES = new Set(['/login', '/invite']);

const page = (pathname: string) => pathname.replace(/\/+$/, '');

/** A page that doesn't show notes. */
export function isAuthPage(pathname: string): boolean {
	return SIGN_IN_PAGES.has(page(pathname)) || page(pathname) === '/authorize';
}

/** `next` arrives in a URL anyone can craft, so only a path on this origin is
    followed. A protocol-relative `//host` or `/\host` would leave it. */
export function safeNext(raw: string | null, origin: string): string {
	if (raw === null || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\'))
		return '/';
	let url: URL;
	try {
		url = new URL(raw, origin);
	} catch {
		return '/';
	}
	if (url.origin !== origin || SIGN_IN_PAGES.has(page(url.pathname))) return '/';
	return url.pathname + url.search + url.hash;
}
