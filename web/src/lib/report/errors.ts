import { clip } from './clip';

const KEPT = 10;
const FRAMES = 8;
const LONGEST = 300;

export interface LoggedError {
	at: string;
	said?: string;
	message: string;
	stack: string[];
}

const log: LoggedError[] = [];

/** An error's text can quote a note. A server refusal quotes a title, and
    JSON.parse quotes its input. */
const unquoted = (text: string) => clip(text.replace(/"[\s\S]*"/, '"…"'), LONGEST);

/** Chrome's stack starts with the message. */
const frames = (stack: string) =>
	stack
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => /^(at |\S*@)\S.*:\d+:\d+\)?$/.test(line))
		.slice(0, FRAMES);

function logError(err: unknown, said?: string): void {
	const error = err instanceof Error ? err : null;
	log.push({
		at: new Date().toISOString(),
		...(said === undefined ? {} : { said }),
		message: error ? unquoted(`${error.name}: ${error.message}`) : typeof err,
		stack: frames(error?.stack ?? '')
	});
	if (log.length > KEPT) log.shift();
}

/** `said` is sent as it is, so it must not contain a note's text or title. */
export function recordError(said: string, err?: unknown): void {
	if (err === undefined) console.error(said);
	else console.error(said, err);
	logError(err, said);
}

export const recentErrors = (): readonly LoggedError[] => [...log];

export function watchErrors(): () => void {
	const thrown = (e: ErrorEvent) => {
		// "Script error." and "ResizeObserver loop…" come with no error object.
		if (e.error == null) logError(undefined, unquoted(e.message));
		else logError(e.error);
	};
	const rejected = (e: PromiseRejectionEvent) => logError(e.reason);
	window.addEventListener('error', thrown);
	window.addEventListener('unhandledrejection', rejected);
	return () => {
		window.removeEventListener('error', thrown);
		window.removeEventListener('unhandledrejection', rejected);
	};
}
