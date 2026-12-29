// The WebAssembly and wasm2js builds have the same exports and memory
// (markdown/wasm/src/lib.rs).

import { Tree } from './tree';

export interface Exports {
	memory: { buffer: ArrayBuffer };
	allocate(len: number): number;
	deallocate(ptr: number, len: number): void;
	parse(ptr: number, len: number, options: number): number;
	source_hash(): number;
}

export type Build = 'wasm' | 'js';

/** The bits, from the lowest, are html, tables, tasks, strikethrough,
    autolinks, footnotes, wikilinks and empty tasks. */
export type Options = number;
export const COMMONMARK: Options = 1;
export const GFM: Options = 63;
export const NOTES: Options = 254;

const HEADER_BYTES = 20;

export class Parser {
	readonly build: Build;
	readonly #x: Exports;
	readonly #encoder = new TextEncoder();

	constructor(exports: Exports, build: Build) {
		this.#x = exports;
		this.build = build;
	}

	get sourceHash(): string {
		const at = this.#x.source_hash();
		return new TextDecoder().decode(new Uint8Array(this.#x.memory.buffer, at, 64));
	}

	/** Only throws when the module traps, which leaves it unusable. */
	parse(text: string, options: Options = NOTES): Tree {
		return new Tree(this.encode(text, options), text);
	}

	encode(text: string, options: Options = NOTES): ArrayBuffer {
		const x = this.#x;
		// A UTF-16 code unit takes at most 3 bytes of UTF-8.
		const cap = text.length * 3;
		const ptr = x.allocate(cap);
		if (ptr === 0) throw new Error('markdown: out of memory');
		try {
			const { written } = this.#encoder.encodeInto(text, new Uint8Array(x.memory.buffer, ptr, cap));
			const out = x.parse(ptr, written, options);
			if (out === 0) throw new Error('markdown: the encoder wrote bytes that are not UTF-8');
			// The parse may have grown the memory, which replaces its buffer.
			const memory = x.memory.buffer;
			const [, n = 0, r = 0, l = 0, s = 0] = new Uint32Array(memory, out, 5);
			const bytes = HEADER_BYTES + 4 * (n + r + 4 * l) + 4 * Math.ceil(s / 4);
			// The next call may free or move the result, so copy it rather than view it.
			return memory.slice(out, out + bytes);
		} finally {
			x.deallocate(ptr, cap);
		}
	}
}

export async function wasmParser(bytes: BufferSource): Promise<Parser> {
	const { instance } = await WebAssembly.instantiate(bytes, {});
	return new Parser(instance.exports as unknown as Exports, 'wasm');
}

/** build-markdown.sh adds the `instantiate` export. Only the newest instance
    works; instances share the module's one view of memory. */
export function jsParser(module: { instantiate(imports: object): unknown }): Parser {
	return new Parser(module.instantiate({}) as Exports, 'js');
}
