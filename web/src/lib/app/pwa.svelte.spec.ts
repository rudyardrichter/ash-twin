import { afterEach, describe, expect, it, vi } from 'vitest';

import { initPwa, serverAhead } from './pwa';

vi.mock('$app/environment', () => ({
	browser: true,
	building: false,
	dev: false,
	version: 'test'
}));

class Worker {
	state: ServiceWorkerState = 'installing';
	onstatechange: (() => void) | null = null;
	postMessage = vi.fn();
	install() {
		this.state = 'installed';
		this.onstatechange?.();
	}
}

class Registration {
	onupdatefound: (() => void) | null = null;
	installing: Worker | null = null;
	waiting: Worker | null = null;
	update = vi.fn(async () => {});
	find(worker = new Worker()) {
		this.installing = worker;
		this.onupdatefound?.();
		return worker;
	}
}

function launch(reg: Registration) {
	const sw = Object.assign(new EventTarget(), { controller: {}, register: async () => reg });
	Object.defineProperty(navigator, 'serviceWorker', { value: sw, configurable: true });
	initPwa();
	return vi.waitFor(() => expect(reg.update).toHaveBeenCalled());
}

const resume = () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));

afterEach(() => {
	vi.restoreAllMocks();
	delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe('a deploy while the server accepts this code', () => {
	it('leaves a worker that installs during a launch waiting', async () => {
		const reg = new Registration();
		const next = (reg.installing = new Worker());
		await launch(reg);
		next.install();
		expect(next.postMessage).not.toHaveBeenCalled();
	});

	it('downloads a new version on a resume, and leaves it waiting', async () => {
		const reg = new Registration();
		await launch(reg);
		const waiting = (reg.waiting = new Worker());
		waiting.install();
		resume();
		await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(2));
		const next = reg.find();
		next.install();
		expect(waiting.postMessage).not.toHaveBeenCalled();
		expect(next.postMessage).not.toHaveBeenCalled();
	});
});

describe('a server ahead of this code', () => {
	it('takes a worker that installs later', async () => {
		const reg = new Registration();
		await launch(reg);
		serverAhead();
		const next = reg.find();
		next.install();
		expect(next.postMessage).toHaveBeenCalledWith('SKIP_WAITING');
	});

	it('takes a worker that the launch was already installing', async () => {
		const reg = new Registration();
		const next = (reg.installing = new Worker());
		await launch(reg);
		serverAhead();
		next.install();
		expect(next.postMessage).toHaveBeenCalledWith('SKIP_WAITING');
	});

	it('takes a worker that was already waiting', async () => {
		const reg = new Registration();
		await launch(reg);
		const waiting = (reg.waiting = new Worker());
		waiting.install();
		serverAhead();
		await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith('SKIP_WAITING'));
	});

	it('takes the version that is installing, not the older one that waits', async () => {
		const reg = new Registration();
		await launch(reg);
		const waiting = (reg.waiting = new Worker());
		waiting.install();
		let next: Worker | undefined;
		reg.update.mockImplementationOnce(async () => {
			next = reg.find();
		});
		serverAhead();
		await vi.waitFor(() => expect(next).toBeDefined());
		next?.install();
		expect(next?.postMessage).toHaveBeenCalledWith('SKIP_WAITING');
		expect(waiting.postMessage).not.toHaveBeenCalled();
	});

	it('takes the waiting worker when the check for a newer one fails', async () => {
		const reg = new Registration();
		await launch(reg);
		const waiting = (reg.waiting = new Worker());
		waiting.install();
		reg.update.mockRejectedValueOnce(new Error('offline'));
		serverAhead();
		await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith('SKIP_WAITING'));
	});

	it('asks a worker it sees twice to take over once', async () => {
		const reg = new Registration();
		const next = (reg.installing = new Worker());
		await launch(reg);
		reg.find(next);
		serverAhead();
		next.install();
		expect(next.postMessage).toHaveBeenCalledOnce();
	});

	it('checks for a new worker at most once in 10 s', async () => {
		const reg = new Registration();
		await launch(reg);
		serverAhead();
		serverAhead();
		await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(2));
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
		serverAhead();
		await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(3));
	});
});
