// A link doesn't grant access; it only opens a page for someone the server
// already shows that page to.

// Ids are URL-safe, so a percent-escape here is a crafted path, never an id.
const PATH = /^\/n\/([\w-]+)\/?$/;

export const permalink = (id: string) => `/n/${id}`;

export function permalinkId(pathname: string): string | null {
	return PATH.exec(pathname)?.[1] ?? null;
}
