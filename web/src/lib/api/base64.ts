// The encrypted note routes take standard base64 with padding, not base64url.

export function base64(bytes: Uint8Array): string {
	let s = '';
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

export function unbase64(text: string): Uint8Array<ArrayBuffer> | null {
	let s: string;
	try {
		s = atob(text);
	} catch {
		return null;
	}
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}
