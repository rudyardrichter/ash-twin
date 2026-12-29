// `core/src/blobs.rs` implements the same grammar, and both are tested against
// `docs/blob-name.vectors.json`.

/** The floor a paste may assume. The server's cap only rises. */
export const MAX_BLOB_BYTES = 10_485_760;

/** The spellings a minted name uses. `jpeg` is accepted on parse and never
    written, so the same bytes always reach one address. */
export type BlobExt = 'png' | 'jpg' | 'gif' | 'webp';

export interface BlobName {
	hash: string;
	/** CSS pixels, not the bitmap's: the size the image was pasted at. */
	w: number;
	h: number;
	ext: BlobExt;
}

const NAME =
	/(?<hash>[0-9a-f]{32})-(?<w>[1-9][0-9]{0,4})x(?<h>[1-9][0-9]{0,4})\.(?<ext>png|jpe?g|gif|webp)/
		.source;

export const BLOB_NAME_RE = new RegExp(`^${NAME}$`);

const IMAGE_LINE_RE = new RegExp(`^!\\[(?<alt>[^\\]]*)\\]\\((?<name>${NAME})\\)[ \\t]*$`);

// Every group in both patterns is mandatory, so a match fills all of them.
type NameGroups = Record<'hash' | 'w' | 'h' | 'ext', string>;
type LineGroups = NameGroups & Record<'alt' | 'name', string>;

export function parseBlobName(name: string): BlobName | null {
	const m = BLOB_NAME_RE.exec(name);
	return m && fields(m.groups as NameGroups);
}

/** The parsed reference on `line`, or null when the whole line isn't one. */
export function imageLine(line: string): (BlobName & { name: string; alt: string }) | null {
	const m = IMAGE_LINE_RE.exec(line);
	if (!m) return null;
	const g = m.groups as LineGroups;
	return { ...fields(g), name: g.name, alt: g.alt };
}

export function imageNames(body: string): Set<string> {
	const names = new Set<string>();
	for (const line of body.split('\n'))
		if (line.startsWith('![')) {
			const name = imageLine(line)?.name;
			if (name !== undefined) names.add(name);
		}
	return names;
}

export function newImageNames(base: string, body: string): string[] {
	const had = imageNames(base);
	return [...imageNames(body)].filter((name) => !had.has(name));
}

export const hasImageLine = (body: string, name: string): boolean => imageNames(body).has(name);

/** Differs from the line that `ref` was parsed from only by its trailing
    whitespace. */
export const imageLineText = (ref: { alt: string; name: string }) => `![${ref.alt}](${ref.name})`;

function fields(g: NameGroups): BlobName {
	return {
		hash: g.hash,
		w: Number(g.w),
		h: Number(g.h),
		ext: g.ext === 'jpeg' ? 'jpg' : (g.ext as BlobExt)
	};
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87A = ascii('GIF87a');
const GIF89A = ascii('GIF89a');
const RIFF = ascii('RIFF');
const WEBP = ascii('WEBP');

function ascii(s: string): number[] {
	return [...s].map((c) => c.charCodeAt(0));
}

/** Reads past the end as a mismatch, so a short buffer never sniffs. */
function at(bytes: Uint8Array, offset: number, sig: number[]): boolean {
	return sig.every((b, i) => bytes[offset + i] === b);
}

/** Only the magic bytes set the type. A clipboard item's declared type could
    mint a name that the server always rejects. */
export function sniffImage(bytes: Uint8Array): BlobExt | null {
	if (at(bytes, 0, PNG)) return 'png';
	if (at(bytes, 0, JPEG)) return 'jpg';
	if (at(bytes, 0, GIF87A) || at(bytes, 0, GIF89A)) return 'gif';
	if (at(bytes, 0, RIFF) && at(bytes, 8, WEBP)) return 'webp';
	return null;
}

/**
 * Rejects when bytes that sniffed cleanly won't decode. The name is a pure
 * function of the bytes and `dpr`, so the same paste dedups to one object.
 */
export async function mintBlobName(
	bytes: Uint8Array<ArrayBuffer>,
	dpr: number
): Promise<string | null> {
	const ext = sniffImage(bytes);
	if (!ext) return null;
	const [hash, bitmap] = await Promise.all([
		hashPrefix(bytes),
		createImageBitmap(new Blob([bytes]))
	]);
	const css = (px: number) => Math.max(1, Math.round(px / dpr));
	const name = `${hash}-${css(bitmap.width)}x${css(bitmap.height)}.${ext}`;
	bitmap.close();
	return BLOB_NAME_RE.test(name) ? name : null;
}

export async function hashPrefix(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	return Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** A response from the cache must have the type that the server would give.
    `nosniff` makes it binding, under a name that is never revalidated. */
export const MIME: Record<BlobExt, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp'
};

/** The name of an image entry of a doc's `meta`. Its 32 digits are random. */
export const IMAGE_ENTRY = /^image:([0-9a-f]{32})$/;

const ENCRYPTED = '.enc';

/** The name of an encrypted image on the routes. `hash` is of the encrypted
    bytes, not the plain ones. */
export const encryptedName = (hash: string): string => `${hash}${ENCRYPTED}`;

export const isEncryptedName = (name: string): boolean => name.endsWith(ENCRYPTED);

export async function isImageOf(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
	const parsed = parseBlobName(name);
	const sniffed = parsed !== null && sniffImage(bytes) === parsed.ext;
	return sniffed && (await hashPrefix(bytes)) === parsed.hash;
}
