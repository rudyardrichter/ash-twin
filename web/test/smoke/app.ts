import { chromium, devices, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, expect, inject } from 'vitest';

export const url = () => inject('url');

export interface Note {
	id: string;
	title: string;
	body: string;
	tags: string[];
	updated_at: string;
}

async function call(method: string, route: string, body?: unknown): Promise<Response> {
	const res = await fetch(`${url()}/api${route}`, {
		method,
		headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	if (!res.ok) throw new Error(`${method} /api${route} answered ${res.status}`);
	return res;
}

const note = async (res: Response) => (await res.json()) as Note;

export const api = {
	list: async () => ((await (await call('GET', '/notes')).json()) as { notes: Note[] }).notes,
	create: async (title: string, body = '', tags: string[] = []) =>
		note(await call('POST', '/notes', { title, body, tags })),
	get: async (id: string) => note(await call('GET', `/notes/${id}`)),
	put: async (id: string, patch: Partial<Omit<Note, 'id'>>) =>
		note(await call('PUT', `/notes/${id}`, patch)),
	del: async (id: string) => void (await call('DELETE', `/notes/${id}`))
};

let made = 0;
export const unique = (stem: string) => `${stem} ${process.pid}-${Date.now()}-${made++}`;

export interface Prefs {
	vim?: boolean;
	/** The flows assume Left unless they say otherwise. */
	justify?: boolean;
	nav?: 'rail' | 'strip';
}

export interface Surface {
	page: Page;
	ctx: BrowserContext;
	errors: string[];
	/** Resolves once the note's doc socket receives the server's state. Until
	    then a READER edit goes over REST, outside the note's undo history. */
	synced: (id: string) => Promise<void>;
}

let browser: Browser | null = null;
const open: BrowserContext[] = [];

export function useBrowser() {
	beforeAll(async () => {
		browser = await chromium.launch({ headless: true });
	});
	afterEach(async () => {
		await Promise.all(open.splice(0).map((c) => c.close()));
	});
	afterAll(async () => {
		await browser?.close();
		browser = null;
	});
}

export async function surface(
	path: string,
	{
		vim = true,
		justify = false,
		nav = 'rail',
		phone = false,
		worker = false
	}: Prefs & { phone?: boolean; worker?: boolean } = {}
): Promise<Surface> {
	if (!browser) throw new Error('call useBrowser() in the file first');
	const ctx = await browser.newContext({
		...(phone ? devices['iPhone 14'] : { viewport: { width: 1440, height: 900 } }),
		serviceWorkers: worker ? 'allow' : 'block'
	});
	open.push(ctx);
	await ctx.addInitScript(
		([vim, justify, nav]) => {
			if (localStorage.getItem('ashtwin-smoke')) return;
			localStorage.setItem('ashtwin-smoke', '1');
			localStorage.setItem('ashtwin-vim', vim ? 'on' : 'off');
			localStorage.setItem('ashtwin-justify', justify ? 'on' : 'off');
			localStorage.setItem('ashtwin-nav', nav);
		},
		[vim, justify, nav] as const
	);
	const page = await ctx.newPage();
	const errors: string[] = [];
	page.on('console', (m) => {
		if (m.type() === 'error') errors.push(m.text());
	});
	page.on('pageerror', (e) => errors.push(e.message));
	const state = new Map<string, Promise<void>>();
	page.on('websocket', (ws) => {
		const id = /\/sync\/([^/?]+)/.exec(ws.url())?.[1];
		if (!id || state.has(id)) return;
		const got = new Promise<void>((done) => {
			// Byte 0 is messageSync and byte 1 is syncStep2, which contains the server's state.
			// The socket's first frame, syncStep1, only contains a state vector.
			const onFrame = ({ payload }: { payload: string | Buffer }) => {
				if (typeof payload === 'string' || payload[0] !== 0 || payload[1] !== 1) return;
				ws.off('framereceived', onFrame);
				done();
			};
			ws.on('framereceived', onFrame);
		});
		state.set(id, got);
	});
	const synced = async (id: string) => {
		await eventually(() => state.has(id)).toBe(true);
		await state.get(id);
		// the page handles the frame in a later task than Playwright's event
		await page.waitForTimeout(50);
	};
	await page.goto(`${url()}${path}`);
	return { page, ctx, errors, synced };
}

export async function keys(page: Page, ...names: string[]) {
	for (const k of names) await page.keyboard.press(k);
}

export const eventually = <T>(read: () => Promise<T> | T, timeout = 5000) =>
	expect.poll(read, { timeout, interval: 50 });
