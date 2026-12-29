<script module lang="ts">
	import type { PasskeyInfo } from '$lib/auth/apert';
	import type { KeyList } from '$lib/keys/state.svelte';

	/** The passkeys of the newest version that the rows lack. */
	const absentOf = (rows: PasskeyInfo[], list: KeyList | null) =>
		list?.passkeys.filter((p) => p.approves && !rows.some((r) => r.id === p.id)) ?? [];

	export const deletedOf = (rows: PasskeyInfo[], list: KeyList | null): string[] =>
		absentOf(rows, list)
			.filter((p) => p.deleted)
			.map((p) => p.id);

	/** Must match the stops the template draws. */
	export const stops = (rows: PasskeyInfo[] | null, list: KeyList | null): number =>
		rows ? rows.length + deletedOf(rows, list).length + 1 : 0;
</script>

<script lang="ts">
	import { dropRejection } from '$lib/app/errors';
	import {
		addPasskey,
		deviceLink,
		loadLists,
		passkeys,
		removePasskey,
		renamePasskey
	} from '$lib/auth/account.svelte';
	import type { InviteLink } from '$lib/auth/apert';
	import { auth, CREDENTIAL_KEY, describe } from '$lib/auth/auth';
	import { isEscChord, type WithTarget } from '$lib/dom';
	import { LINES } from '$lib/keys/lines';
	import type { Finishing, Outcome } from '$lib/keys/setup';
	import { ENCRYPTION, keys } from '$lib/keys/state.svelte';
	import { ageSince } from '$lib/notes/age';

	import Btn from '../Btn.svelte';
	import type AddDevice from './AddDevice.svelte';
	import Part, { SEP, type StopProps } from './Part.svelte';

	let { stop, armed, twice }: StopProps = $props();

	const ago = ageSince();

	function signedInWith(): string | null {
		try {
			return localStorage.getItem(CREDENTIAL_KEY);
		} catch {
			return null;
		}
	}
	const here = signedInWith();

	const dates = (p: PasskeyInfo) =>
		`made ${ago(p.created_at)}` +
		(p.last_used_at === null ? '' : `${SEP}used ${ago(p.last_used_at)}`);

	// A browser fails a second passkey prompt while one is open, and the page
	// would show that failure as an error.
	let asking = false;

	async function ask(change: () => Promise<void>) {
		if (asking) return;
		asking = true;
		await change();
		asking = false;
	}

	const add = () => ask(addPasskey);

	/** "Add another device" is disabled from its press until its frame closes, so
	    a frame has one invite. */
	type Linking =
		| { step: 'idle' }
		| { step: 'asking' }
		| { step: 'open'; Frame: typeof AddDevice; link: InviteLink };
	let linking = $state.raw<Linking>({ step: 'idle' });
	$effect(() => {
		deviceLink.open = linking.step !== 'idle';
		return () => (deviceLink.open = false);
	});

	const addDevice = () =>
		ask(async () => {
			linking = { step: 'asking' };
			passkeys.failed = null;
			// The QR encoder loads with the frame, and not with settings.
			const frame = import('./AddDevice.svelte');
			frame.catch(dropRejection('the frame; the await below says so after the prompt'));
			try {
				const link = await auth.link();
				linking = { step: 'open', Frame: (await frame).default, link };
			} catch (err) {
				passkeys.failed = describe(err);
				linking = { step: 'idle' };
			}
		});

	function done() {
		linking = { step: 'idle' };
		void loadLists();
	}

	const list = $derived(
		ENCRYPTION && keys.offered && keys.on && keys.list.read === 'answered' ? keys.list : null
	);
	const listed = (id: string) => list?.passkeys.find((p) => p.id === id) ?? null;
	const approving = $derived(list?.passkeys.filter((p) => p.approves).length ?? 0);
	const absent = $derived(passkeys.rows ? absentOf(passkeys.rows, list) : []);
	const deleted = $derived(passkeys.rows ? deletedOf(passkeys.rows, list) : []);
	const setup = () => import('$lib/keys/setup');

	// The rows and the list are from two reads, and they can disagree on whether the
	// account has a passkey. Both are read again, at most once per passkey, so two
	// reads that never match don't loop.
	const reread: string[] = [];
	$effect(() => {
		const rows = passkeys.rows ?? [];
		const has = (id: string) => rows.some((r) => r.id === id);
		const differ = (list?.passkeys ?? []).filter(
			(p) => p.approves && p.deleted === has(p.id) && !reread.includes(p.id)
		);
		if (passkeys.rows === null || differ.length === 0) return;
		reread.push(...differ.map((p) => p.id));
		void loadLists();
		void import('$lib/keys/sync').then((m) => m.readKeys(), dropRejection('the next open reads'));
	});

	async function settle(out: Outcome) {
		if (out.step === 'failed') passkeys.failed = out.line;
		if (out.step === 'done') {
			pending = null;
			await loadLists();
		}
	}

	/** The server deletes the passkey from the account when it takes the version. */
	async function removeListed(id: string) {
		passkeys.failed = null;
		await settle(await (await setup()).removePasskey(id));
	}

	// The account keeps one passkey to sign in with, and `passkeys` of a version
	// is never empty. A passkey that the account deleted counts toward neither.
	// One that the rows lack counts as deleted, also before the list says so.
	const removable = (id: string, rows: number) =>
		rows > 1 && (!listed(id)?.approves || approving - absent.length > 1);

	function remove(id: string) {
		if (!twice(id)) return;
		const byVersion = keys.setUp && listed(id)?.approves === true;
		void ask(byVersion ? () => removeListed(id) : () => removePasskey(id));
	}

	/** `code` is null while the field is closed. */
	interface Pending {
		id: string;
		finishing: Finishing;
		code: string | null;
	}
	let pending = $state.raw<Pending | null>(null);
	let wrongCode = $state(false);

	const finish = (id: string) =>
		ask(async () => {
			passkeys.failed = null;
			if (pending?.id === id && Date.now() < pending.finishing.expires) {
				return settle(await pending.finishing.confirm({ kind: 'passkey' }));
			}
			pending = null;
			const out = await (await setup()).finishSetup(id);
			if ('confirm' in out) pending = { id, finishing: out, code: null };
			else await settle(out);
		});

	const finishWithCode = () =>
		ask(async () => {
			if (pending?.code == null) return;
			passkeys.failed = null;
			const out = await pending.finishing.confirm({ kind: 'code', typed: pending.code });
			wrongCode = out.step === 'failed' && out.line === LINES.codeWrong;
			await settle(out);
		});

	function codeKey(e: KeyboardEvent) {
		const esc = isEscChord(e);
		if (!esc && e.key !== 'Enter') return;
		e.stopPropagation();
		e.preventDefault();
		if (esc && pending) pending = { ...pending, code: null };
		else void finishWithCode();
	}

	interface Renaming {
		id: string;
		from: HTMLElement;
	}
	let renaming = $state.raw<Renaming | null>(null);
	let saving = $state.raw<Record<string, string>>({});
	const shown = (p: PasskeyInfo) => saving[p.id] ?? p.label;

	// The value is set once, so a response that changes the label doesn't replace
	// what the person is typing.
	function init(field: HTMLInputElement, name: string) {
		field.value = name;
		field.focus();
		field.select();
	}

	function fieldKey(e: KeyboardEvent) {
		const esc = isEscChord(e);
		if (!esc && e.key !== 'Enter') return;
		// Settings closes on Esc from any field.
		e.stopPropagation();
		// Safari sends the Enter that ends a composition after it, as key code 229.
		if (e.isComposing || e.keyCode === 229) return;
		// Without this, the Enter also presses "rename" once the focus is back on it.
		e.preventDefault();
		const from = renaming?.from;
		if (esc) renaming = null;
		from?.focus();
	}

	/* Leaving the field saves, because a phone's "Done" only takes the focus
	   away. Enter saves by giving the focus back. */
	async function leave(e: WithTarget<FocusEvent, HTMLInputElement>, p: PasskeyInfo) {
		if (!document.hasFocus() || renaming?.id !== p.id) return;
		const label = e.currentTarget.value.trim();
		renaming = null;
		if (label === '' || label === shown(p)) return;
		saving = { ...saving, [p.id]: label };
		await renamePasskey(p.id, label);
		// A later rename of the same passkey has its own name here.
		if (saving[p.id] === label)
			saving = Object.fromEntries(Object.entries(saving).filter(([id]) => id !== p.id));
	}
</script>

<Part title="Passkeys" failed={passkeys.failed}>
	{#if passkeys.rows}
		{@const rows = passkeys.rows}
		{#each rows as p, i (p.id)}
			{@const key = listed(p.id)}
			{@const confirming = pending?.id === p.id}
			{@const finishes = list !== null && keys.setUp && !key?.approves}
			<div
				{...stop(i)}
				class={[stop(i).class, { off: key !== null && !key.supported, two: finishes }]}
			>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					<circle cx="5" cy="11" r="2.75" />
					<path d="M7 9l6-6M11 5l1.75 1.75M9.25 6.75L10.5 8" />
				</svg>
				<div class="what">
					{#if renaming?.id === p.id}
						<input
							type="text"
							aria-label="passkey name"
							maxlength="64"
							autocomplete="off"
							spellcheck="false"
							use:init={shown(p)}
							onkeydown={fieldKey}
							onblur={(e) => leave(e, p)}
						/>
					{:else}
						<b>{shown(p)}</b>
					{/if}
					<span>
						{#if p.id === here}<i class="here">this device</i>{SEP}{/if}{dates(p)}
					</span>
				</div>
				{#if finishes}
					<Btn go onclick={() => finish(p.id)}>
						{confirming ? 'confirm with another passkey' : 'finish setup'}
					</Btn>
				{/if}
				{#if !confirming}
					<Btn quiet onclick={(e) => (renaming = { id: p.id, from: e.currentTarget })}>rename</Btn>
				{/if}
				{#if removable(p.id, rows.length)}
					<Btn
						disabled={linking.step !== 'idle'}
						quiet={armed !== p.id}
						go={armed === p.id}
						onclick={() => remove(p.id)}
					>
						{armed === p.id ? 'remove?' : 'remove'}
					</Btn>
				{/if}
			</div>
			{#if armed === p.id}
				<p class="warn">This also signs out devices and disconnects apps that used this passkey.</p>
			{/if}
			{#if pending && confirming}
				<div class="instead">
					{#if pending.code === null}
						<Btn quiet onclick={() => pending && (pending = { ...pending, code: '' })}>
							Use your recovery code instead
						</Btn>
					{:else}
						<input
							class:bad={wrongCode}
							type="text"
							name="recovery-code"
							aria-label="recovery code"
							autocomplete="off"
							autocapitalize="characters"
							spellcheck="false"
							value={pending.code}
							oninput={(e) => {
								wrongCode = false;
								if (pending) pending = { ...pending, code: e.currentTarget.value };
							}}
							onkeydown={codeKey}
							{@attach (el: HTMLElement) => el.focus()}
						/>
						<Btn go onclick={finishWithCode}>Confirm</Btn>
					{/if}
				</div>
			{/if}
		{/each}
		{#each deleted as id, i (id)}
			<div {...stop(rows.length + i)} class={[stop(rows.length + i).class, 'off']}>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					<circle cx="5" cy="11" r="2.75" />
					<path d="M7 9l6-6M11 5l1.75 1.75M9.25 6.75L10.5 8" />
				</svg>
				<div class="what"><b>Deleted passkey</b></div>
				{#if keys.setUp && approving > 1}
					<Btn
						disabled={linking.step !== 'idle'}
						quiet={armed !== id}
						go={armed === id}
						onclick={() => remove(id)}
					>
						{armed === id ? 'remove?' : 'remove'}
					</Btn>
				{/if}
			</div>
		{/each}
		<div {...stop(rows.length + deleted.length)}>
			<Btn disabled={linking.step !== 'idle'} onclick={addDevice}>Add another device</Btn>
			<Btn onclick={add}>Add a passkey</Btn>
		</div>
	{/if}
</Part>

{#if linking.step === 'open'}
	<linking.Frame link={linking.link} ondone={done} />
{/if}

<style>
	.warn {
		margin: 0;
		padding: 0 var(--space-4) var(--space-1);
		font: calc(12px * var(--ui-scale)) / 1.5 var(--sans);
		color: var(--muted);
	}
	.instead {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: 0 var(--space-4) var(--space-1);
	}
	.instead input {
		flex: 1;
		min-width: 0;
		height: calc(28px * var(--box-scale));
		padding: 0 var(--space-2);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--ground);
		color: var(--ink);
		font-family: var(--mono);
	}
	.instead input.bad {
		border-color: var(--bad);
	}
	@media (pointer: fine) {
		.instead input {
			font-size: calc(12.5px * var(--ui-scale));
		}
	}
	@media (pointer: coarse) {
		.instead input {
			min-height: var(--tap-target);
		}
	}
</style>
