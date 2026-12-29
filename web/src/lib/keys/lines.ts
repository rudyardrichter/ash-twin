export const LINES = {
	reach: "Couldn't reach the server. Check your connection and try again.",
	passkey:
		"Couldn't set up this device with that passkey. Use another device or your recovery code.",
	codeWrong: 'That recovery code is incorrect. Check it and try again.',
	codeNoKey:
		"Couldn't set up this device with that recovery code. Use another device or your passkey.",
	neither: "Couldn't set up this device with that passkey or code. Use another device.",
	alreadyOn:
		"Encryption was already turned on from another device. The code you just saved won't work; keep the one that device showed you.",
	notSaved: "Your new code wasn't saved. Your old code still works.",
	less: 'The server has lost part of your key list. Ask the admin to restore it.',
	rejected: 'That passkey was not accepted.',
	failed: 'Something went wrong. Try again.'
} as const;

export type Line = (typeof LINES)[keyof typeof LINES];

export type Outcome = { step: 'done' } | { step: 'cancelled' } | { step: 'failed'; line: Line };
