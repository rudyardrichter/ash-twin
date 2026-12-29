// Short vibrations. iOS doesn't support navigator.vibrate, so these do nothing there.

function vibrate(ms: number): Promise<void> {
	if (typeof navigator !== 'undefined' && 'vibrate' in navigator) navigator.vibrate(ms);
	return Promise.resolve();
}

export const tapLight = () => vibrate(10);
export const notifySuccess = () => vibrate(15);
export const notifyError = () => vibrate(40);
