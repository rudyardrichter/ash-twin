/** JSON with half of a surrogate pair gets a 400 from the server. */
export const clip = (text: string, max: number) => text.slice(0, max).replace(/\p{Cs}/gu, '');
