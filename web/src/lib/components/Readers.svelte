<!-- A failure goes to the notice, so the rows never move under the pointer. -->
<script module lang="ts">
	import type { Person } from '$lib/notes/types';

	/** Must match apert's handle rule. */
	const OUTSIDE = /[^a-z0-9-]/g;

	export function typedHandle(raw: string): string {
		return raw.toLowerCase().replace(OUTSIDE, '');
	}

	const OFFERS = 4;

	/** A handle equal to `typed` goes first, so longer matches can't push it off
	    the list. */
	export function matchHandles(
		known: Iterable<Person>,
		typed: string,
		skip: (p: Person) => boolean
	): Person[] {
		if (typed === '') return [];
		const found: Person[] = [];
		for (const p of known) {
			const handle = p.handle.toLowerCase();
			if (skip(p) || !handle.startsWith(typed)) continue;
			if (handle === typed) found.unshift(p);
			else found.push(p);
		}
		return found.slice(0, OFFERS);
	}
</script>

<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';

	import { ApiError, type Readers, type ReadersState } from '$lib/api/client';
	import { dropRejection } from '$lib/app/errors';
	import { notice } from '$lib/app/notice.svelte';
	import { isEscChord, isOverlayChord, keepChars, type WithTarget } from '$lib/dom';
	import { ENCRYPTION, keys } from '$lib/keys/state.svelte';
	import { notifyError, notifySuccess, tapLight } from '$lib/haptics';
	import { colorOf } from '$lib/notes/author';
	import { notes } from '$lib/notes/store.svelte';
	import { docTitled } from '$lib/notes/title';
	import type { Note } from '$lib/notes/types';

	import { glyph, READERS, readersOf } from './ReadersMark.svelte';

	let {
		note,
		asks,
		onexit,
		phone = false
	}: {
		note: Note;
		/** Reads the title in the note's live doc. The stored row never has a
		    title that another note in its namespace has. */
		asks: () => unknown;
		/** The app's key handler skips a key typed in a field, so the card never
		    gets the exit chord from this one. */
		onexit?: () => void;
		phone?: boolean;
	} = $props();

	const uid = $props.id();
	const STATES: readonly ReadersState[] = ['public', 'private', 'shared'];

	const sealed = $derived(notes.form(note.id) !== 'plain');
	const form = $derived(
		sealed ? 'Encrypted' : ENCRYPTION && keys.on ? 'Private, not encrypted' : null
	);

	let settled = $state.raw<Person[]>([]);
	const leaving = new SvelteSet<string>();
	let picked = $state<ReadersState | null>(null);
	/** The newest press is "people" with nobody chosen. The server gets the
	    change only with the first person. */
	let wanting = $state(false);
	let typed = $state('');
	let at = $state(0);
	/** The typed text of the newest add. Its offers close at the press, and
	    only a success empties the field. */
	let sent = $state('');
	let refused = $state(false);
	let fresh = $state('');
	let fieldEl = $state<HTMLInputElement>();
	let listEl = $state<HTMLElement>();

	const people = $derived(
		settled
			.filter((p) => !leaving.has(p.id))
			.sort((a, b) => a.handle.localeCompare(b.handle, undefined, { sensitivity: 'base' }))
	);
	const aimed = $derived(picked ?? readersOf(note));
	const shown = $derived(sealed ? 'private' : wanting ? 'shared' : aimed);
	const rows = $derived<readonly ReadersState[]>(sealed ? ['private'] : STATES);
	/** The handles the field never sends, in lower case. The server rejects the
	    owner's handle as it rejects one that nobody has. */
	const taken = $derived(
		new Set(
			[notes.person(notes.me ?? '')?.handle ?? '', ...people.map((p) => p.handle)].map((h) =>
				h.toLowerCase()
			)
		)
	);
	const offers = $derived(
		matchHandles(notes.people.values(), typed, (p) => taken.has(p.handle.toLowerCase()))
	);
	/** The last row sends the typed text unchanged, for a person missing from
	    `notes.people`. */
	const lookup = $derived(
		typed !== '' && !taken.has(typed) && offers[0]?.handle.toLowerCase() !== typed
	);
	const offered = $derived(offers.length + Number(lookup));
	const offering = $derived(typed !== sent && offered > 0);
	const mark = $derived(Math.min(at, offered - 1));

	function took(answer: Readers) {
		settled = answer.people;
	}

	onMount(() => {
		const failed = dropRejection('a press on "people" reads the list again');
		if (!sealed) notes.readers(note.id).then(took, failed);
	});

	let presses = 0;
	let changes = 0;

	/** Never rejects. */
	async function change(
		next: ReadersState,
		edit?: (have: Person[]) => string[],
		added?: string
	): Promise<void> {
		const press = ++presses;
		const mine = ++changes;
		const was = wanting;
		const text = typed;
		picked = next;
		if (added === undefined) wanting = false;
		let ok = true;
		let nobody = false;
		try {
			const answer = await notes.setReaders(note.id, next, edit);
			if (added !== undefined) {
				fresh = added.toLowerCase();
				if (phone) void notifySuccess();
			}
			took(answer);
		} catch (err) {
			ok = false;
			nobody = err instanceof ApiError && err.status === 422;
			say(err, next, added);
		}
		if (mine === changes) picked = null;
		if (press === presses) wanting = !ok && was;
		if (added === undefined) return;
		if (!ok) {
			// for a handle that nobody has, the offers would cover the list again
			if (sent === text && !nobody) sent = '';
			return;
		}
		// letters typed since the press are another person's
		if (typed === text) typed = '';
		await tick();
		// `scrollIntoView` would also move the pane and the sheet
		const row = listEl?.querySelector('.fresh')?.getBoundingClientRect();
		const box = listEl?.getBoundingClientRect();
		if (listEl && row && box)
			listEl.scrollTop += Math.min(0, row.top - box.top) + Math.max(0, row.bottom - box.bottom);
	}

	async function choose(next: ReadersState) {
		// a press on "people" while it's shown reads the list again, which retries
		// a failed read
		if (next === shown && next !== 'shared') return;
		const press = ++presses;
		if (phone) void tapLight();
		if (next !== 'shared') {
			wanting = false;
			typed = '';
			sent = '';
			refused = false;
			if (next !== aimed) void change(next);
			return;
		}
		const was = wanting;
		wanting = true;
		await tick();
		fieldEl?.focus();
		try {
			took(await notes.readers(note.id));
		} catch (err) {
			if (press === presses) wanting = was;
			return say(err, next);
		}
		if (press !== presses || people.length === 0) return;
		wanting = false;
		if (aimed !== 'shared') void change('shared');
	}

	function remove(person: Person) {
		if (phone) void tapLight();
		leaving.add(person.id);
		const rest = (have: Person[]) => have.filter((p) => p.id !== person.id).map((p) => p.handle);
		void change('shared', rest).then(() => leaving.delete(person.id));
	}

	function add(handle = offers[mark]?.handle ?? typed) {
		if (handle === '' || taken.has(handle.toLowerCase())) return void (typed = '');
		if (phone) void tapLight();
		sent = typed;
		void change('shared', (have) => [...have.map((p) => p.handle), handle], handle);
	}

	/** Toward private or shared, and for a draft, only the viewer's other private
	    note of that title can cause a 409. Toward public, the store's notes show
	    which note has it. */
	function refusal(next: ReadersState): [string, string] {
		const given = asks();
		const title = docTitled(given) ? given : note.title;
		const twin = title.toLowerCase();
		const mine =
			next !== 'public' ||
			note.titled === false ||
			notes.all.some(
				(n) =>
					n.id !== note.id &&
					n.private === true &&
					n.titled !== false &&
					notes.owns(n) &&
					n.title.toLowerCase() === twin
			);
		return [
			mine
				? 'You already have a private note called {title}.'
				: "There's already a public note called {title}.",
			title
		];
	}

	function say(err: unknown, next: ReadersState, added?: string) {
		if (phone) void notifyError();
		const status = err instanceof ApiError ? err.status : 0;
		if (status === 409) notice.flash(...refusal(next));
		else if (status === 422 && added !== undefined) {
			refused = true;
			notice.flash(`There's no one called ${added}.`);
		} else notice.flash("Couldn't change who can read this note.");
	}

	function fieldKey(e: WithTarget<KeyboardEvent, HTMLInputElement>) {
		if (e.key === 'Enter' || e.key === ' ' || (e.key === ',' && !isOverlayChord(e))) {
			e.preventDefault();
			// a second press must not send a pending add again
			if (typed !== sent) add();
		} else if (offering && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
			e.preventDefault();
			at = Math.max(0, mark + (e.key === 'ArrowDown' ? 1 : -1));
		} else if (isEscChord(e) && typed === '') {
			onexit?.();
		} else if (isEscChord(e)) {
			// The sheet closes on this chord.
			e.preventDefault();
			e.stopPropagation();
			typed = '';
			sent = '';
			refused = false;
		}
	}

	/** A press on an offer must leave the cursor in the field. */
	const keepFocus = (e: MouseEvent) => e.preventDefault();
</script>

<div class="readers" class:phone>
	{#each rows as s (s)}
		<button
			type="button"
			class="opt"
			class:chosen={shown === s}
			class:open={s === 'shared' && shown === s}
			aria-pressed={shown === s}
			data-count={s === 'shared' && people.length > 0 ? people.length : undefined}
			onclick={() => choose(s)}>{@render glyph(s)}{(s === 'private' && form) || READERS[s]}</button
		>
	{/each}
	{#if sealed}
		<p class="sealed">
			An encrypted note can't be shared yet. Copy it into a new note to share it.
		</p>
	{:else if phone || shown === 'shared' || people.length > 0}
		<div class="under" class:on={shown === 'shared'}>
			{#if shown === 'shared'}
				<div class="adding">
					<input
						bind:this={fieldEl}
						class="field"
						class:refused
						value={typed}
						oninput={(e) => {
							refused = false;
							sent = '';
							at = 0;
							typed = keepChars(e.currentTarget, typedHandle);
						}}
						onkeydown={fieldKey}
						onanimationend={() => (refused = false)}
						placeholder="add people"
						maxlength="32"
						enterkeyhint="done"
						autocapitalize="none"
						autocomplete="off"
						spellcheck="false"
						role="combobox"
						aria-label="add a person by handle"
						aria-expanded={offering}
						aria-controls={offering ? `${uid}-offers` : undefined}
						aria-activedescendant={offering ? `${uid}-${mark}` : undefined}
					/>
					{#if offering}
						<div class="offers" id="{uid}-offers" role="listbox" aria-label="people">
							{#each offers as p, i (p.id)}
								<button
									type="button"
									class="offer author-ink"
									class:sel={i === mark}
									style:--author={colorOf(p)}
									id="{uid}-{i}"
									role="option"
									aria-selected={i === mark}
									tabindex="-1"
									onmousedown={keepFocus}
									onpointermove={() => (at = i)}
									onclick={() => add(p.handle)}
									><span class="handle"
										><span class="typed">{p.handle.slice(0, typed.length)}</span>{p.handle.slice(
											typed.length
										)}</span
									>{#if i === mark}<span class="ret" aria-hidden="true">↵</span>{/if}</button
								>
							{/each}
							{#if lookup}
								<button
									type="button"
									class="offer lookup"
									class:sel={mark === offers.length}
									id="{uid}-{offers.length}"
									role="option"
									aria-selected={mark === offers.length}
									tabindex="-1"
									onmousedown={keepFocus}
									onpointermove={() => (at = offers.length)}
									onclick={() => add(typed)}
									><span class="handle">look up <span class="typed">{typed}</span></span
									>{#if mark === offers.length}<span class="ret" aria-hidden="true">↵</span
										>{/if}</button
								>
							{/if}
						</div>
					{/if}
				</div>
			{/if}
			<div
				bind:this={listEl}
				class="list"
				class:dim={shown !== 'shared'}
				inert={shown !== 'shared'}
			>
				{#each people as p (p.id)}
					<div
						class="person author-ink"
						class:fresh={p.handle.toLowerCase() === fresh}
						style:--author={colorOf(p)}
						onanimationend={() => (fresh = '')}
					>
						<span class="handle">{p.handle}</span><button
							type="button"
							class="x"
							aria-label="remove {p.handle}"
							onclick={() => remove(p)}>×</button
						>
					</div>
				{/each}
			</div>
		</div>
	{/if}
</div>

<style>
	.readers {
		--row: calc(30px * var(--box-scale));
		--radio: calc(12px * var(--box-scale));
		--edge: 10px;
		--gap: var(--space-2);
		--glyph-size: calc(14px * var(--box-scale));
		--glyphs: calc(var(--edge) + var(--radio) + var(--gap));
		--lead: calc(var(--glyph-size) + var(--gap));
		--out: 7px;
		display: flex;
		flex-direction: column;
	}
	.opt {
		display: flex;
		align-items: center;
		gap: var(--gap);
		height: calc(34px * var(--box-scale));
		min-height: 0;
		padding: 0 var(--edge);
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		font: 400 calc(12.5px * var(--ui-scale)) var(--mono);
		text-align: left;
		cursor: pointer;
	}
	.opt::before {
		box-sizing: border-box;
		flex: none;
		width: var(--radio);
		height: var(--radio);
		border: 1.5px solid;
		border-radius: 50%;
		content: '';
	}
	.opt.chosen {
		--glyph-stroke: 1.8;
		background: var(--cursorbg);
		color: var(--ink);
	}
	.opt.chosen::before {
		background: radial-gradient(closest-side, currentColor 54%, transparent 62%);
	}
	.opt.open {
		border-radius: var(--radius-sm) var(--radius-sm) 0 0;
	}
	.opt[data-count]::after {
		margin-left: auto;
		color: var(--muted);
		content: attr(data-count);
	}
	@media (hover: hover) {
		.opt:hover {
			color: var(--ink);
		}
	}
	.sealed {
		max-width: calc(30ch * var(--box-scale));
		margin: 0;
		padding: var(--space-2) var(--edge) var(--space-2) calc(var(--glyphs) + var(--lead));
		color: var(--muted);
		font: 400 calc(12.5px * var(--ui-scale)) / 1.45 var(--sans);
	}

	.under {
		padding: 0 var(--edge) var(--space-2) var(--glyphs);
		border-radius: 0 0 var(--radius-sm) var(--radius-sm);
	}
	.under.on {
		background: var(--cursorbg);
	}
	.adding {
		position: relative;
		margin-top: var(--space-1);
	}
	.field {
		box-sizing: border-box;
		width: 100%;
		height: var(--row);
		min-height: 0;
		padding: 0 9px 0 calc(var(--lead) - 1px);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		outline: 0;
		background: var(--ground);
		color: var(--ink);
		font: 400 calc(12.5px * var(--ui-scale)) var(--mono);
		caret-color: var(--ink);
	}
	.field::placeholder {
		color: var(--muted);
		opacity: 0.6;
	}
	.field:focus {
		border-color: var(--muted);
	}
	.field.refused {
		animation: refuse var(--duration-base) var(--ease-out);
	}
	/* Half a row at the edge shows that the list scrolls. The list extends --out
	   past the field, or it clips the remove button. */
	.list {
		display: flex;
		flex: none;
		flex-direction: column;
		max-height: calc(5.5 * var(--row));
		margin-right: calc(-1 * var(--out));
		padding-right: var(--out);
		overflow-y: auto;
		overscroll-behavior: contain;
		scrollbar-width: thin;
	}
	.list.dim {
		opacity: 0.45;
	}
	.list.dim .x {
		visibility: hidden;
	}
	.person,
	.offer {
		display: flex;
		flex: none;
		align-items: center;
		gap: var(--space-1);
		height: var(--row);
		font: 400 calc(12.5px * var(--ui-scale)) var(--mono);
		text-shadow: none;
	}
	.person {
		padding-left: var(--lead);
		color: var(--author-full);
	}
	.handle {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.person.fresh .handle {
		animation: arrive var(--duration-base) var(--ease-out);
	}
	.x {
		display: grid;
		flex: none;
		place-items: center;
		width: calc(22px * var(--box-scale));
		height: calc(22px * var(--box-scale));
		min-height: 0;
		margin-right: calc(-1 * var(--out));
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		font: 400 calc(14px * var(--ui-scale)) / 1 var(--sans);
		cursor: pointer;
	}
	@media (hover: hover) {
		.x:hover {
			color: var(--ink);
		}
	}
	.offers {
		--pad: var(--space-1);
		position: absolute;
		top: calc(100% + 3px);
		right: 0;
		left: 0;
		z-index: 1;
		display: flex;
		flex-direction: column;
		padding: var(--pad);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--surface);
		box-shadow:
			0 5px 16px -7px var(--sheet-shadow),
			0 2px 6px var(--sheet-shadow);
	}
	.offer {
		min-height: 0;
		padding: 0 6px 0 calc(var(--lead) - var(--pad) - 1px);
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--muted);
		text-align: left;
		cursor: pointer;
	}
	.offer.sel {
		background: var(--cursorbg);
	}
	.offer.author-ink {
		color: var(--author-rest);
	}
	.typed {
		color: var(--ink);
	}
	.author-ink .typed {
		color: var(--author-full);
	}
	.ret {
		color: var(--muted);
		font-size: calc(11px * var(--ui-scale));
	}
	@keyframes refuse {
		25% {
			transform: translateX(-4px);
		}
		75% {
			transform: translateX(4px);
		}
	}
	@keyframes arrive {
		from {
			transform: translateX(-6px);
			opacity: 0;
		}
	}

	.readers.phone {
		--row: var(--tap-target);
		--radio: calc(18px * var(--box-scale));
		--edge: var(--space-4);
		--gap: var(--space-3);
		--glyph-size: calc(20px * var(--box-scale));
		--out: var(--space-4);
		gap: var(--space-1);
		padding: 0 var(--space-2) var(--space-3);
	}
	.phone .opt {
		height: max(calc(52px * var(--box-scale)), var(--tap-target));
		font-size: calc(1rem * var(--ui-scale));
	}
	/* one height in every state, so the sheet never resizes under the finger */
	.phone .under {
		display: flex;
		flex-direction: column;
		box-sizing: border-box;
		height: calc(3.5 * var(--row) + var(--space-1) + var(--space-2));
		margin-top: calc(-1 * var(--space-1));
	}
	/* iOS zooms the page on focusing a field under 16px. */
	.phone .field {
		font-size: max(16px, calc(1rem * var(--ui-scale)));
	}
	.phone .list {
		max-height: calc(2.5 * var(--row));
	}
	.phone .person,
	.phone .offer {
		font-size: calc(1rem * var(--ui-scale));
	}
	.phone .x {
		width: var(--tap-target);
		height: var(--tap-target);
		font-size: calc(1.25rem * var(--ui-scale));
	}
	/* Taller than the list, the offers would pass the sheet's edge. */
	.phone .offers {
		max-height: calc(2.5 * var(--row));
		overflow-y: auto;
		overscroll-behavior: contain;
	}
</style>
