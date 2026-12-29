// The `.svelte` in the name is for browser mode, not Svelte.

import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BlockEditorHandle } from '$lib/app/block-editor';
import { notice } from '$lib/app/notice.svelte';
import { mountParaEditor } from '$lib/app/para-editor';

import vectorFile from '../../../../docs/blob-name.vectors.json';

import { cacheHas, itemBytes, wipeImages } from './blob-testing';
import { readItems } from './images-db';
import { pasteMedia } from './paste';
import { drain } from './upload';

const vectors = vectorFile.vectors;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function bytesOf(b64: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function file(bytes: Uint8Array<ArrayBuffer>, type: string, name = 'x'): File {
	return new File([bytes], name, { type });
}

const asFile = (v: (typeof vectors)[number]) => file(bytesOf(v.bytes_b64), v.type);

const NOTE = 'paste-spec-note';
let asked: string[] = [];
let inserted: string[] = [];
const target = {
	note: () => {
		asked.push(view?.state.doc.toString() ?? '');
		return NOTE;
	},
	inserted: () => void inserted.push(view?.state.doc.toString() ?? '')
};

let host: HTMLElement | null = null;
let view: EditorView | null = null;

function mount(doc = '', caret = 0): EditorView {
	host = document.createElement('div');
	document.body.append(host);
	view = new EditorView({
		parent: host,
		state: EditorState.create({
			doc,
			selection: { anchor: caret },
			extensions: [pasteMedia(target)]
		})
	});
	return view;
}

function transfer(files: File[], text = ''): DataTransfer {
	const data = new DataTransfer();
	if (text) data.setData('text/plain', text);
	for (const f of files) data.items.add(f);
	return data;
}

function dispatchPaste(view: EditorView, data: DataTransfer): boolean {
	const event = new ClipboardEvent('paste', { clipboardData: data, cancelable: true });
	view.contentDOM.dispatchEvent(event);
	return event.defaultPrevented;
}

const paste = (view: EditorView, ...files: File[]) => dispatchPaste(view, transfer(files));
const pasteText = (view: EditorView, text: string) => dispatchPaste(view, transfer([], text));

const body = () => view!.state.doc.toString();
const settled = (ref: string) => vi.waitFor(() => expect(body()).toContain(ref));

beforeEach(async () => {
	await wipeImages();
	asked = [];
	inserted = [];
	// Restarts the clear timer that a previous test's notice started.
	notice.flash('');
	notice.text = null;
	// Every paste ends in a pass, and a server that responded would let the
	// pass change the item during an assertion.
	vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));
});

afterEach(async () => {
	view?.destroy();
	host?.remove();
	view = host = null;
	// The pass of a paste ends while `fetch` still rejects, so it doesn't send a
	// request.
	await drain();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('pasting an image', () => {
	it.each(vectors)('mints $expected_name at dpr $dpr', async (v) => {
		// The name records display size, so each vector has the ratio it was minted at.
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount();

		expect(paste(view!, asFile(v))).toBe(true);

		await settled(v.expected_name);
		expect(body()).toBe(`![](${v.expected_name})`);
	});

	it('writes the bytes while the buffer is still empty', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount();
		const real = IDBObjectStore.prototype.put;
		const bufferAtWrite: string[] = [];
		IDBObjectStore.prototype.put = function (
			this: IDBObjectStore,
			value: unknown,
			key?: IDBValidKey
		) {
			bufferAtWrite.push(body());
			return real.call(this, value, key);
		};

		try {
			paste(view!, asFile(v));
			await settled(v.expected_name);
		} finally {
			IDBObjectStore.prototype.put = real;
		}

		// The bytes and the item, in one transaction.
		expect(bufferAtWrite).toEqual(['', '']);
		expect(await itemBytes(v.expected_name)).toEqual(bytesOf(v.bytes_b64));
		const items = await readItems();
		expect(items).toMatchObject([
			{
				name: v.expected_name,
				bytes: true,
				server: false,
				notes: { [NOTE]: { plain: true, deleted: null } }
			}
		]);
		const at = items[0]!.notes[NOTE]!.pasted!;
		expect(Math.abs(Date.now() - at)).toBeLessThan(5_000);
	});

	it('puts nothing in the cache that answers image requests', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount();
		paste(view!, asFile(v));
		await settled(v.expected_name);
		expect(await cacheHas(v.expected_name)).toBe(false);
	});

	it('asks for its note at the paste, and tells its caller in the task of each insert', async () => {
		const png = vectors[0]!;
		const jpeg = vectors[1]!;
		vi.stubGlobal('devicePixelRatio', 1);
		mount();
		paste(view!, asFile(png), asFile(jpeg));
		await settled(jpeg.expected_name);
		expect(asked).toEqual(['']);
		expect(inserted).toEqual([
			`![](${png.expected_name})`,
			`![](${png.expected_name})\n![](${jpeg.expected_name})`
		]);
	});

	it('takes the extension from the bytes, never from the declared type', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount();

		paste(view!, file(bytesOf(v.bytes_b64), 'image/gif'));
		await settled(v.expected_name);

		expect(body()).toBe(`![](${v.expected_name})`);
		expect((await readItems()).map((item) => item.name)).toEqual([v.expected_name]);
	});

	it('puts the reference on a line of its own, splitting the line it lands in', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount('abc', 1);

		paste(view!, asFile(v));
		await settled(v.expected_name);

		expect(body()).toBe(`a\n![](${v.expected_name})\nbc`);
	});

	it("doesn't add a newline the buffer already provides", async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount('a\n\nb', 2);

		paste(view!, asFile(v));
		await settled(v.expected_name);

		expect(body()).toBe(`a\n![](${v.expected_name})\nb`);
	});

	it('replaces the selection, as a text paste does', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount('take this out', 0);
		view!.dispatch({ selection: { anchor: 5, head: 9 } });

		paste(view!, asFile(v));
		await settled(v.expected_name);

		expect(body()).toBe(`take \n![](${v.expected_name})\n out`);
	});

	it('lands several images on consecutive lines in clipboard order', async () => {
		const png = vectors[0]!;
		const jpeg = vectors[1]!;
		const gif = vectors[2]!;
		vi.stubGlobal('devicePixelRatio', 1);
		mount();

		paste(view!, asFile(png), asFile(jpeg), asFile(gif));
		await settled(gif.expected_name);

		expect(body()).toBe(
			`![](${png.expected_name})\n![](${jpeg.expected_name})\n![](${gif.expected_name})`
		);
	});
});

describe('a paste that cannot be taken', () => {
	it('leaves a text paste to CodeMirror, byte for byte', async () => {
		mount('ab', 1);

		pasteText(view!, 'XY');

		expect(body()).toBe('aXYb');
		expect(await readItems()).toEqual([]);
	});

	it('names the type the clipboard declared and inserts nothing', async () => {
		mount();

		expect(paste(view!, file(new Uint8Array([0x49, 0x49, 0x2a, 0x00]), 'image/tiff'))).toBe(true);

		await vi.waitFor(() => expect(notice.text).toBe("can't paste image/tiff"));
		expect(body()).toBe('');
		expect(await readItems()).toEqual([]);
	});

	it('refuses bytes over the 10 MiB floor', async () => {
		const huge = new Uint8Array(10 * 1024 * 1024 + 1);
		huge.set(PNG);
		mount();

		paste(view!, file(huge, 'image/png'));

		await vi.waitFor(() => expect(notice.text).toBe('image too large (max 10 MiB)'));
		expect(body()).toBe('');
		expect(await readItems()).toEqual([]);
	});

	it('survives bytes that sniff cleanly and will not decode', async () => {
		const corrupt = new Uint8Array(64);
		corrupt.set(PNG);
		mount();

		paste(view!, file(corrupt, 'image/png'));

		await vi.waitFor(() => expect(notice.text).toBe("can't paste that image"));
		expect(body()).toBe('');
		expect(await readItems()).toEqual([]);
	});

	it('lets one refused item through without dropping the ones after it', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount();

		paste(view!, file(new Uint8Array([0x49, 0x49, 0x2a, 0x00]), 'image/tiff'), asFile(v));
		await settled(v.expected_name);

		expect(body()).toBe(`![](${v.expected_name})`);
		expect(notice.text).toBe("can't paste image/tiff");
	});

	it('hands back the clipboard text when every image is refused', async () => {
		mount();

		dispatchPaste(
			view!,
			transfer([file(new Uint8Array([0x49, 0x49, 0x2a, 0x00]), 'image/tiff')], 'a\tb\tc')
		);

		// A spreadsheet copy has the cells and a picture of them.
		await vi.waitFor(() => expect(body()).toBe('a\tb\tc'));
		expect(notice.text).toBe("can't paste image/tiff");
	});

	it('keeps the text out of the way when an image did land', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mount();

		dispatchPaste(view!, transfer([asFile(v)], 'cells'));
		await settled(v.expected_name);

		expect(body()).toBe(`![](${v.expected_name})`);
	});

	it('says so when the editor closes before the reference lands', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		const dying = mount();

		paste(dying, asFile(v));
		// The session ends inside the decode, and a dispatch into a destroyed
		// view is dropped.
		dying.destroy();
		view = null;

		await vi.waitFor(() => expect(notice.text).toBe('image not inserted (editor closed)'));
		// The item had no note and no bytes before the paste, so the undo deletes it.
		await vi.waitFor(async () => expect(await readItems()).toEqual([]));
		expect(await itemBytes(v.expected_name)).toBeNull();
		expect(inserted).toEqual([]);
	});

	it('keeps the item of an earlier paste when a later one finds the editor closed', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		const first = mount();
		paste(first, asFile(v));
		await settled(v.expected_name);
		const was = (await readItems())[0]!.notes[NOTE]!;

		paste(first, asFile(v));
		first.destroy();
		view = null;

		await vi.waitFor(() => expect(notice.text).toBe('image not inserted (editor closed)'));
		await vi.waitFor(async () => expect((await readItems())[0]?.notes[NOTE]).toEqual(was));
		expect(await itemBytes(v.expected_name)).toEqual(bytesOf(v.bytes_b64));
	});

	it('inserts no reference when the outbox write fails', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		const real = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = () => {
			throw new DOMException('quota', 'QuotaExceededError');
		};
		mount();

		try {
			paste(view!, asFile(v));
			await vi.waitFor(() => expect(notice.text).toBe("can't store image"));
		} finally {
			IDBObjectStore.prototype.put = real;
		}

		expect(body()).toBe('');
		expect(await readItems()).toEqual([]);
	});
});

describe('the paragraph editor', () => {
	let para: BlockEditorHandle | null = null;
	let el: HTMLElement | null = null;

	function mountPara(doc: string, from: number, to: number, caret: number) {
		el = document.createElement('div');
		el.style.width = '400px';
		document.body.append(el);
		para = mountParaEditor(el, {
			doc,
			paste: target,
			from,
			to,
			caret,
			measure: (s) => s.length * 10,
			onExit() {},
			onRange() {},
			onIntent() {}
		});
	}

	const pasteInto = (data: DataTransfer) =>
		el!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data }));

	afterEach(() => {
		para?.destroy();
		el?.remove();
		para = el = null;
	});

	it('puts the reference on a line of its own, splitting the paragraph', async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mountPara('abc', 0, 3, 1);
		pasteInto(transfer([asFile(v)]));
		await vi.waitFor(() => expect(para!.buffer()).toContain(v.expected_name));
		expect(para!.buffer()).toBe(`a\n![](${v.expected_name})\nbc`);
	});

	it("doesn't add a newline at the paragraph's start, and takes the clipboard text when the image is refused", async () => {
		const v = vectors[0]!;
		vi.stubGlobal('devicePixelRatio', v.dpr);
		mountPara('a\n\nb', 3, 4, 3);
		pasteInto(transfer([asFile(v)]));
		await vi.waitFor(() => expect(para!.buffer()).toContain(v.expected_name));
		expect(para!.buffer()).toBe(`a\n\n![](${v.expected_name})\nb`);
		pasteInto(transfer([file(new Uint8Array(PNG), 'image/png')], 'plain'));
		await vi.waitFor(() => expect(para!.buffer()).toContain('plain'));
	});
});
