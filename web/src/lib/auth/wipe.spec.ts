import { afterEach, describe, expect, it, vi } from 'vitest';

import { IMAGES_DB, OLD_DB } from '$lib/blobs/images-db';
import { askedDb, KEYS_DB } from '$lib/keys/device';
import { enlist, unlist } from '$lib/notes/listed';
import { notes } from '$lib/notes/store.svelte';

import { docIds, userDatabases, userKeys, wipeDevice } from './wipe';

describe('userKeys', () => {
	it("takes the user's data and leaves the device settings", () => {
		const keys = [
			'ashtwin:minted',
			'ashtwin:unsynced',
			'ashtwin:capture-draft',
			'ashtwin-view',
			'ashtwin-theme',
			'ashtwin-note-size',
			'ashtwin-vim',
			'ashtwin-nav',
			'some-other-app'
		];
		expect(userKeys(keys)).toEqual([
			'ashtwin:minted',
			'ashtwin:unsynced',
			'ashtwin:capture-draft',
			'ashtwin-view'
		]);
	});

	it("treats a key nobody listed as the user's", () => {
		expect(userKeys(['ashtwin-something-new'])).toEqual(['ashtwin-something-new']);
	});

	it('leaves the owner and the pending mark for the end of the wipe', () => {
		expect(userKeys(['ashtwin:user', 'ashtwin:wipe-pending'])).toEqual([]);
	});

	it('takes the list of encrypted notes and the stored titles', () => {
		const keys = ['ashtwin:encrypted', 'ashtwin:titles'];
		expect(userKeys(keys)).toEqual(keys);
	});
});

describe('docIds', () => {
	afterEach(() => vi.restoreAllMocks());

	it('has the notes that the corpus lacks: unreadable ones, and listed ones', () => {
		notes.all = [];
		notes.insertLocal({
			id: 'shown',
			title: '',
			body: '',
			tags: [],
			created_at: '',
			updated_at: ''
		});
		vi.spyOn(notes, 'unreadableIds').mockReturnValue(['unreadable']);
		enlist('deleted-elsewhere');
		enlist('shown');
		expect(docIds().sort()).toEqual(['deleted-elsewhere', 'shown', 'unreadable']);
		unlist('deleted-elsewhere');
		unlist('shown');
		notes.all = [];
	});
});

describe('userDatabases', () => {
	it('takes the note docs, the images, and the outbox of the build before', () => {
		const names = ['ashtwin:note:01abc', undefined, IMAGES_DB, 'other', OLD_DB, 'ashtwin:note:02'];
		expect(userDatabases(names)).toEqual([
			'ashtwin:note:01abc',
			IMAGES_DB,
			OLD_DB,
			'ashtwin:note:02'
		]);
	});

	it("takes the device's keys", () => {
		expect(userDatabases(['ashtwin:keys', 'ashtwin:keys-of-another-app'])).toEqual([
			'ashtwin:keys'
		]);
	});

	it("leaves the times of the device's asks, which a sign-out must not clear", () => {
		expect(userDatabases([KEYS_DB, askedDb()])).toEqual([KEYS_DB]);
	});
});

describe('wipeDevice', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('marks the wipe first, and forgets the owner and the mark last', async () => {
		const log: string[] = [];
		const storage = (stored: Map<string, string>, name = '') =>
			new Proxy(
				{
					getItem: (k: string) => stored.get(k) ?? null,
					setItem: (k: string, v: string) => {
						log.push(`set ${name}${k}`);
						stored.set(k, v);
					},
					removeItem: (k: string) => {
						log.push(`remove ${name}${k}`);
						stored.delete(k);
					}
				},
				{
					ownKeys: () => [...stored.keys()],
					getOwnPropertyDescriptor: (_, k) => ({
						enumerable: true,
						configurable: true,
						value: stored.get(String(k))
					})
				}
			);
		const stored = new Map([
			['ashtwin:user', '{}'],
			['ashtwin:minted', '[]'],
			['ashtwin-theme', 'dark']
		]);
		const tab = new Map([['ashtwin-view', '{}']]);
		vi.stubGlobal('localStorage', storage(stored));
		vi.stubGlobal('sessionStorage', storage(tab, 'session '));
		vi.stubGlobal('indexedDB', {
			databases: async () => [{ name: 'ashtwin:note:a' }, { name: IMAGES_DB }, { name: OLD_DB }],
			deleteDatabase: (name: string) => {
				log.push(`drop ${name}`);
				const req: Record<string, () => void> = {};
				queueMicrotask(() => req.onsuccess?.());
				return req;
			}
		});
		await wipeDevice();
		expect(log).toEqual([
			'set ashtwin:wipe-pending',
			'remove ashtwin:minted',
			'remove session ashtwin-view',
			'drop ashtwin:note:a',
			`drop ${IMAGES_DB}`,
			`drop ${OLD_DB}`,
			'remove ashtwin:user',
			'remove ashtwin:wipe-pending'
		]);
		expect([...stored.keys()]).toEqual(['ashtwin-theme']);
		expect([...tab.keys()]).toEqual([]);
	});
});
