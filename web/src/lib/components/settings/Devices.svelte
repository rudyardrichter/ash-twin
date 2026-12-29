<script module lang="ts">
	import type { SessionInfo } from '$lib/auth/apert';
	import type { KeyList, ListedDevice } from '$lib/keys/state.svelte';

	export interface Row {
		key: string;
		label: string;
		session: SessionInfo | null;
		device: ListedDevice | null;
		current: boolean;
		/** Milliseconds. */
		seen: number | null;
	}

	export function rowsOf(sessions: SessionInfo[], list: KeyList | null): Row[] {
		const devices = list?.devices ?? [];
		// The current session belongs to this device even when the server hasn't bound it to one.
		const own = devices.find((d) => d.recipient === list?.device);
		const of = (s: SessionInfo) =>
			devices.find((d) => d.sessions.includes(s.id)) ?? (s.current ? own : undefined) ?? null;
		const rows: Row[] = [];
		for (const s of sessions) {
			const device = of(s);
			const row = device && rows.find((r) => r.device === device);
			if (row) {
				if (s.current) Object.assign(row, { session: s, current: true });
				row.seen = Math.max(row.seen ?? 0, s.last_seen_at);
				continue;
			}
			const seen = Math.max(s.last_seen_at, (device?.seen ?? 0) * 1000);
			rows.push({
				key: device?.recipient ?? s.id,
				label: device?.label || s.label,
				session: s,
				device,
				current: s.current,
				seen
			});
		}
		for (const device of devices.filter((d) => !rows.some((r) => r.device === d))) {
			rows.push({
				key: device.recipient,
				label: device.label,
				session: null,
				device,
				current: false,
				seen: device.seen === null ? null : device.seen * 1000
			});
		}
		return rows;
	}

	const others = (rows: Row[]) => rows.some((r) => !r.current);

	/** Must match the stops the template draws. */
	export const stops = (sessions: SessionInfo[] | null, list: KeyList | null): number => {
		if (!sessions) return 0;
		const rows = rowsOf(sessions, list);
		return rows.length + (others(rows) ? 1 : 0);
	};
</script>

<script lang="ts">
	import { dropRejection } from '$lib/app/errors';
	import {
		apps,
		deviceLink,
		removal,
		revokeOthers,
		revokeSession,
		sessions
	} from '$lib/auth/account.svelte';
	import type { WithTarget } from '$lib/dom';
	import { ENCRYPTION, keys } from '$lib/keys/state.svelte';
	import { ageSince } from '$lib/notes/age';

	import Btn from '../Btn.svelte';
	import Popup from '../Popup.svelte';
	import Part, { SEP, type StopProps } from './Part.svelte';

	let { stop, armed, twice }: StopProps = $props();

	const ago = ageSince();
	const listed = $derived(ENCRYPTION && keys.offered && keys.on);
	const list = $derived(listed && keys.list.read === 'answered' ? keys.list : null);
	const rows = $derived(sessions.rows ? rowsOf(sessions.rows, list) : null);

	const again = () =>
		ENCRYPTION &&
		void import('$lib/keys/sync').then((m) => m.readKeys(), dropRejection('the next open reads'));

	// The server ends every session of a device that a version removes.
	const end = (row: Row) =>
		void revokeSession(row.session?.id ?? null, row.device?.recipient ?? null).then(() => {
			// A load would clear the line of a removal that failed.
			if (row.device && sessions.failed === null) void sessions.load();
			again();
		});

	interface Removing {
		row: Row;
		from: HTMLElement;
		others: boolean;
	}
	let removing = $state.raw<Removing | null>(null);

	function remove(e: WithTarget<MouseEvent, HTMLButtonElement>, row: Row) {
		if (!twice(row.key)) return;
		if (keys.setUp && row.device?.unshared)
			removing = { row, from: e.currentTarget, others: false };
		else end(row);
	}

	// Only a version removes a device with no session, and only a device that is set
	// up signs one.
	const removable = (row: Row) => !row.current && (row.session !== null || keys.setUp);

	let asking = $state.raw<HTMLElement | null>(null);

	// Popup calls `onclose`, which clears `asking`, before its button's press.
	let opener: HTMLElement | null = null;

	function ask(e: WithTarget<MouseEvent, HTMLButtonElement>) {
		asking = opener = e.currentTarget;
	}

	function signOutOthers() {
		const mine = keys.list.device;
		const devices = (list?.devices ?? []).map((d) => d.recipient).filter((id) => id !== mine);
		void revokeOthers(devices).then(again);
	}

	function everywhere() {
		const unshared = keys.setUp && rows?.find((r) => !r.current && r.device?.unshared);
		if (unshared && opener) removing = { row: unshared, from: opener, others: true };
		else signOutOthers();
	}
</script>

<Part title="Devices" failed={sessions.failed}>
	{#if rows}
		{#each rows as row, i (row.key)}
			{@const unset = listed && list !== null && row.device === null}
			{@const asks = unset && keys.setUp && row.session !== null && !row.current}
			<div {...stop(i)} class={[stop(i).class, { off: unset, two: asks }]}>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					<rect x="2" y="3" width="12" height="8" rx="1.5" />
					<path d="M6 14h4" />
				</svg>
				<div class="what">
					<b>{row.label}</b>
					<span>
						{#if row.current}<i class="here">this device</i>{SEP}{/if}{#if unset}not set up{SEP}{/if}{#if row.seen !== null}seen
							{ago(row.seen)}{/if}
					</span>
				</div>
				{#if asks}
					<Btn quiet onclick={() => (keys.answering = row.session?.id ?? null)}>set up</Btn>
				{/if}
				{#if removable(row)}
					<Btn quiet={armed !== row.key} go={armed === row.key} onclick={(e) => remove(e, row)}>
						{armed === row.key ? 'remove?' : 'remove'}
					</Btn>
				{/if}
			</div>
		{/each}
		{#if others(rows)}
			<div {...stop(rows.length)}>
				<Btn disabled={deviceLink.open} onclick={ask}>Sign out everywhere else</Btn>
			</div>
		{/if}
		{#if removal.done}
			<div class="removed">
				<p>
					If the person who has a removed device could know your recovery code, make a new one.
					Remove its passkey under Passkeys too, if it has one.
				</p>
				<p>
					Removing a device protects your notes if it was lost or sold, but not if the person who
					has it also controls the server.
				</p>
				<Btn onclick={() => (keys.showPart = 'code')}>New recovery code</Btn>
			</div>
		{/if}
	{/if}
</Part>

{#if asking}
	<Popup
		title="Sign out everywhere else?"
		width="340px"
		opener={asking}
		buttons={[{ label: 'Cancel' }, { label: 'Sign out', go: true, press: everywhere }]}
		onclose={() => (asking = null)}
	>
		{#if apps.rows?.some((app) => app.reuse_detected_at === null)}
			You'll be signed out on all other devices, and your connected apps will be disconnected.
		{:else}
			You'll be signed out on all other devices.
		{/if}
	</Popup>
{/if}

{#if removing}
	{@const row = removing.row}
	{@const press = removing.others ? signOutOthers : () => end(row)}
	<Popup
		title={`Remove ${row.label}?`}
		width="340px"
		opener={removing.from}
		buttons={[{ label: 'Cancel' }, { label: 'Remove', danger: true, press }]}
		onclose={() => (removing = null)}
	>
		{row.label} has private notes that your other devices can't read yet. Open the app there first so
		it can share them. If you remove it now and can't use it again, those notes will be lost.
	</Popup>
{/if}

<style>
	.removed {
		padding: var(--space-1) var(--space-4) var(--space-2);
	}
	.removed p {
		margin: 0 0 6px;
		font: calc(12px * var(--ui-scale)) / 1.5 var(--sans);
		color: var(--muted);
	}
</style>
