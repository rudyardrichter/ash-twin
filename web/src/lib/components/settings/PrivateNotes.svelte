<!-- j and k skip this part. Tab and the mouse reach its buttons. -->
<script lang="ts">
	import { onMount } from 'svelte';

	import { recordError } from '$lib/report/errors';
	import { dropRejection } from '$lib/app/errors';
	import { reloadToNewest } from '$lib/app/pwa';
	import { passkeys, removal, revokeSession, sessions } from '$lib/auth/account.svelte';
	import { isEscChord, type WithTarget } from '$lib/dom';
	import type { AskShown } from '$lib/keys/ask';
	import { LINES } from '$lib/keys/lines';
	import type { Outcome, Shown } from '$lib/keys/setup';
	import { keys } from '$lib/keys/state.svelte';
	import { ageSince } from '$lib/notes/age';

	import Btn from '../Btn.svelte';
	import ErrorLine from '../ErrorLine.svelte';
	import Popup from '../Popup.svelte';
	import Part from './Part.svelte';

	const ago = ageSince();
	/** These lines point to another way, so the field closes on them. */
	const NO_KEY: readonly string[] = [LINES.codeNoKey, LINES.neither];

	type Way = 'passkey' | 'ask' | 'code';
	type Frame =
		| { is: 'state' }
		| { is: 'code'; shown: Shown; new: boolean; copied: boolean; saved: boolean }
		| { is: 'field'; typed: string };
	interface Failed {
		way: Way | 'on';
		line: string;
	}

	let frame = $state.raw<Frame>({ is: 'state' });
	let failed = $state.raw<Failed | null>(null);
	let busy = $state(false);
	let explaining = $state.raw<HTMLElement | null>(null);
	let removing = $state.raw<HTMLElement | null>(null);
	let part = $state<HTMLElement | null>(null);

	const supported = $derived(keys.list.passkeys.filter((p) => p.supported).map((p) => p.id));
	// With rows, `passkeys.failed` is the line of an action in the passkey part.
	const read = $derived(
		(passkeys.rows === null && passkeys.failed !== null) || keys.list.read === 'failed'
			? 'failed'
			: passkeys.rows === null || keys.list.read === 'waiting'
				? 'waiting'
				: 'answered'
	);
	const less = $derived(keys.problem?.kind === 'less');
	const waits = $derived(keys.problem?.kind === 'waits' ? keys.problem : null);
	const noCode = $derived(keys.problem?.kind === 'code');
	const other = $derived(waits ? (waits.label ?? 'the other device') : '');
	const dark = $derived.by((): Way => {
		if (failed?.way === 'passkey' || failed?.way === 'code') return 'ask';
		return supported.length > 0 ? 'passkey' : 'code';
	});

	onMount(() => {
		void import('$lib/keys/sync').then((m) => m.readKeys(), dropRejection('the next open reads'));
	});

	const ask = () => import('$lib/keys/ask');
	let asked = $state.raw<AskShown>({ is: 'idle' });

	// An ask from before the part opened shows its digits again.
	$effect(() => {
		if (!keys.needsSetup) return;
		let stop = () => {};
		let left = false;
		void ask().then((m) => {
			if (!left) stop = m.watchAsk((shown) => (asked = shown));
		}, dropRejection('the next open watches the ask'));
		return () => {
			left = true;
			stop();
		};
	});

	// The rows of the two lists above arrive later and push this part down.
	const above = $derived(
		(passkeys.rows !== null || passkeys.failed !== null) &&
			(sessions.rows !== null || sessions.failed !== null) &&
			keys.list.read !== 'waiting'
	);

	$effect(() => {
		if (keys.showPart !== 'code') return;
		keys.showPart = 'private';
		void show(true);
	});

	$effect(() => {
		if (keys.showPart !== 'private' || !part) return;
		part.scrollIntoView({ block: 'start' });
		if (above) keys.showPart = null;
	});

	const setup = () => import('$lib/keys/setup');

	function explain(e: WithTarget<MouseEvent, HTMLButtonElement>) {
		explaining = e.currentTarget;
	}

	function askRemove(e: WithTarget<MouseEvent, HTMLButtonElement>) {
		removing = e.currentTarget;
	}

	function said(way: Failed['way'], out: Outcome): boolean {
		failed = out.step === 'failed' ? { way, line: out.line } : null;
		return out.step === 'done';
	}

	async function during<T>(work: () => Promise<T>): Promise<T | null> {
		if (busy) return null;
		busy = true;
		try {
			return await work();
		} catch (err) {
			recordError('the private notes part', err);
			failed = { way: 'on', line: 'Something went wrong. Try again.' };
			return null;
		} finally {
			busy = false;
		}
	}

	const show = (isNew: boolean) =>
		during(async () => {
			failed = null;
			const m = await setup();
			const shown = await (isNew ? m.newRecoveryCode() : m.turnOn());
			if (shown) frame = { is: 'code', shown, new: isNew, copied: false, saved: false };
		});

	async function copy() {
		if (frame.is !== 'code') return;
		try {
			await navigator.clipboard.writeText(frame.shown.code);
			frame = { ...frame, copied: true };
		} catch {
			failed = { way: 'on', line: "This page can't reach the clipboard." };
		}
	}

	const save = () =>
		during(async () => {
			if (frame.is !== 'code') return;
			const kept = frame;
			if (!said('on', await kept.shown.save())) return;
			removal.done = false;
			frame = kept.new ? { ...kept, saved: true } : { is: 'state' };
		});

	const withDevice = () =>
		during(async () => {
			failed = null;
			if (asked.is !== 'asking') await (await ask()).startAsk();
		});

	function stopAsk() {
		if (asked.is !== 'asking' && asked.is !== 'failed') return;
		const ends = dropRejection('the server ends the ask after ten minutes');
		void ask()
			.then((m) => m.stopAsk())
			.catch(ends);
	}

	const withPasskey = () =>
		during(async () => {
			stopAsk();
			return said('passkey', await (await setup()).setUpWithPasskey(supported));
		});

	function typeCode() {
		stopAsk();
		frame = { is: 'field', typed: '' };
	}

	const withCode = () =>
		during(async () => {
			if (frame.is !== 'field') return;
			const out = await (await setup()).setUpFromCode(frame.typed);
			const noKey = out.step === 'failed' && NO_KEY.includes(out.line);
			if (said('code', out) || noKey) frame = { is: 'state' };
		});

	function fieldKey(e: KeyboardEvent) {
		if (isEscChord(e)) {
			// Settings goes back a page on Esc from any field.
			e.stopPropagation();
			e.preventDefault();
			frame = { is: 'state' };
			failed = null;
		} else if (e.key === 'Enter' && !e.isComposing) {
			e.stopPropagation();
			e.preventDefault();
			void withCode();
		}
	}

	function typed(e: WithTarget<Event, HTMLInputElement>) {
		frame = { is: 'field', typed: e.currentTarget.value };
	}

	function removeOther() {
		if (!waits) return;
		const session = keys.list.devices.find((d) => d.recipient === waits.device)?.sessions[0];
		void revokeSession(session ?? null, waits.device).then(() =>
			import('$lib/keys/sync').then((m) => m.readKeys())
		);
	}

	const code = $derived(frame.is === 'code' ? frame.shown.code.split('-') : []);
	const wrongCode = $derived(frame.is === 'field' && failed?.way === 'code');
</script>

{#snippet glyph(d: string)}
	<svg viewBox="0 0 16 16" aria-hidden="true"><path {d} /></svg>
{/snippet}

{#snippet warn()}
	{@render glyph('M8 2.3 14.4 13.2H1.6ZM8 6.6v3.1M8 11.5v.1')}
{/snippet}

{#snippet how()}
	<Btn quiet onclick={explain}>
		<svg class="info" viewBox="0 0 16 16" aria-hidden="true">
			<circle cx="8" cy="8" r="6.25" /><path d="M8 7.25v4" />
			<circle class="dot" cx="8" cy="4.9" r="0.6" />
		</svg>How this works
	</Btn>
{/snippet}

{#snippet error()}
	{#if failed}<ErrorLine line={failed.line} />{/if}
{/snippet}

{#snippet recovery()}
	<div class="row">
		{@render glyph(
			'M4.5 2h7A1.5 1.5 0 0 1 13 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 12.5v-9A1.5 1.5 0 0 1 4.5 2ZM5.5 5.5h5M5.5 8h5M5.5 10.5h3'
		)}
		<div class="what">
			<b>Recovery code</b>
			{#if keys.list.codeMade !== null}<span>made {ago(keys.list.codeMade * 1000)}</span>{/if}
		</div>
		<Btn disabled={busy || less} onclick={() => show(true)}>New recovery code</Btn>
	</div>
{/snippet}

<div bind:this={part}>
	{#if frame.is === 'code'}
		<Part title="Your recovery code" failed={null}>
			<div class="body">
				<div class="code">{code.slice(0, 3).join('-')}<br />{code.slice(3).join('-')}</div>
				{#if frame.saved}
					<p class="fine">Your new code works. Your old code no longer does.</p>
					<div class="btns"><Btn go onclick={() => (frame = { is: 'state' })}>Done</Btn></div>
				{:else}
					<p class="fine">
						Write it down or save it in a password manager. If you lose every device, this code will
						open your notes.
					</p>
					<p class="fine">This is only shown once!</p>
					{#if frame.new}
						<p class="fine">Your old code will stop working when you press "I saved it".</p>
					{/if}
					{@render error()}
					<div class="btns">
						<Btn onclick={copy}>{frame.copied ? 'Copied' : 'Copy'}</Btn>
						<Btn go disabled={busy} onclick={save}>I saved it</Btn>
					</div>
				{/if}
			</div>
		</Part>
	{:else if frame.is === 'field'}
		<Part title="Recovery code" failed={null}>
			<div class="body">
				<input
					class="field"
					class:bad={wrongCode}
					type="text"
					name="recovery-code"
					aria-label="recovery code"
					autocomplete="off"
					autocapitalize="characters"
					spellcheck="false"
					value={frame.typed}
					oninput={typed}
					onkeydown={fieldKey}
					{@attach (el: HTMLElement) => el.focus()}
				/>
				{@render error()}
				<div class="btns"><Btn go disabled={busy} onclick={withCode}>Set up this device</Btn></div>
			</div>
		</Part>
	{:else}
		<Part title="Private notes" failed={read === 'failed' ? LINES.reach : null}>
			{#if read === 'failed'}
				<div class="body"><div class="btns">{@render how()}</div></div>
			{:else if read === 'answered'}
				<div class="body">
					{#if less}
						<div class="trouble" role="alert">
							{@render warn()}
							<div>
								<b>Private notes aren't syncing on this device.</b>
								<p>
									The server has lost part of your key list. You can't fix this yourself; ask the
									admin to restore it. Your writing is still saved locally until then.
								</p>
							</div>
						</div>
					{:else if waits}
						<div class="trouble" role="alert">
							{@render warn()}
							<div>
								<b>Private notes aren't syncing on this device.</b>
								<p>
									This device and {other} have conflicting encryption keys. Your writing is still saved
									locally until you resolve this.
								</p>
								<ol>
									<li>Reload the app on both devices.</li>
									<li>If that doesn't help, remove {other} and set it up again.</li>
								</ol>
								<div class="btns">
									<Btn go onclick={() => void reloadToNewest()}>Reload</Btn>
									<Btn onclick={askRemove}>Remove {other}</Btn>
								</div>
							</div>
						</div>
					{/if}

					{#if !keys.on}
						<p class="state">
							{@render glyph(
								'M4 8h6a1.5 1.5 0 0 1 1.5 1.5V13A1.5 1.5 0 0 1 10 14.5H4A1.5 1.5 0 0 1 2.5 13V9.500A1.5 1.5 0 0 1 4 8ZM9 8V4.500a2.750 2.750 0 0 1 5.500 0V6'
							)}
							Encryption is off. The server can read your private notes.
						</p>
						{@render error()}
						<div class="btns">
							<Btn go disabled={busy} onclick={() => show(false)}>Turn on encryption</Btn>
							{@render how()}
						</div>
						<p class="fine">
							Your devices will encrypt each new private note, and only your devices will be able to
							read it. Your private notes from before won't be encrypted.
						</p>
					{:else if keys.setUp}
						{#if !less && !waits}
							<p class="state">
								{@render glyph(
									'M5.250 7.500V5a2.750 2.750 0 0 1 5.500 0v2.500M4.500 7.500h7A1.5 1.5 0 0 1 13 9v4a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 13V9a1.5 1.5 0 0 1 1.5-1.5Z'
								)}
								Encryption is on.
							</p>
						{/if}
						{#if noCode}
							<div class="trouble" role="alert">
								{@render warn()}
								<div>
									<b>Your recovery code has stopped working.</b>
									<p>Make a new one so you can still open your notes if you lose your devices.</p>
									<div class="btns">
										<Btn go disabled={busy} onclick={() => show(true)}>New recovery code</Btn>
									</div>
								</div>
							</div>
						{/if}
						{@render error()}
						{#if !noCode}{@render recovery()}{/if}
						<div class="btns">{@render how()}</div>
						{#if keys.problem === null}
							<p class="fine">If you lose every device, your recovery code will open your notes.</p>
						{/if}
						<p class="fine">
							New private notes are encrypted. Your other private notes aren't, and an encrypted
							note can't be shared yet.
						</p>
					{:else}
						<p class="state">
							{@render glyph(
								'M5.250 7.500V5a2.750 2.750 0 0 1 5.500 0v2.500M4.500 7.500h7A1.5 1.5 0 0 1 13 9v4a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 13V9a1.5 1.5 0 0 1 1.5-1.5Z'
							)}
							Encryption is on, but this device isn't set up yet.
						</p>
						<div class="btns">
							<span class="lead">Set up with</span>
							{#if supported.length > 0}
								<Btn go={dark === 'passkey'} disabled={busy} onclick={withPasskey}>Your passkey</Btn
								>
							{/if}
							<Btn go={dark === 'ask'} disabled={busy} onclick={withDevice}>Another device</Btn>
							<Btn go={dark === 'code'} disabled={busy} onclick={typeCode}>Your recovery code</Btn>
						</div>
						{#if asked.is === 'asking'}
							<p class="ask">Type this code on another device.</p>
							<div class="code">{asked.digits.slice(0, 3)} {asked.digits.slice(3)}</div>
							<p class="wait">Waiting for your other device.</p>
						{/if}
						{#if asked.is === 'asking' || asked.is === 'failed'}
							{#if asked.line}<ErrorLine line={asked.line} />{/if}
						{/if}
						{@render error()}
						<div class="btns">{@render how()}</div>
					{/if}
				</div>
			{/if}
		</Part>
	{/if}
</div>

{#if explaining}
	<Popup
		title="How private notes are encrypted"
		width="480px"
		opener={explaining}
		buttons={[{ label: 'Close', go: true }]}
		onclose={() => (explaining = null)}
	>
		<div class="explain">
			<p>
				With encryption on, each new private note is encrypted on your device, and only your devices
				can read it.
			</p>
			<ul>
				<li>
					Your browser generates a secret encryption key. The server only stores encrypted copies of
					it, which your devices, supported passkeys and your recovery code can decrypt.
				</li>
				<li>
					If you lose access to every device, every supported passkey <em>and</em> your recovery
					code, <strong>nobody can decrypt your notes; they will be lost.</strong> The admin can reset
					your sign-in, but not your key.
				</li>
				<li>Removing a device rotates the keys on your other devices.</li>
				<li>A device is signed out after 90 days without use.</li>
				<li>
					The server can't read the content of encrypted notes, but it can see their size and
					modification time.
				</li>
				<li>
					A note that was private before you turned encryption on, or that you make private later,
					isn't encrypted.
				</li>
				<li>
					An encrypted note can't be shared yet. Any note you share with others isn't encrypted.
				</li>
			</ul>
		</div>
	</Popup>
{/if}

{#if removing}
	<Popup
		title={`Remove ${other}?`}
		width="340px"
		opener={removing}
		buttons={[{ label: 'Cancel' }, { label: 'Remove', danger: true, press: removeOther }]}
		onclose={() => (removing = null)}
	>
		{other} has private notes that your other devices can't read yet. Open the app there first so it can
		share them. If you remove it now and can't use it again, those notes will be lost.
	</Popup>
{/if}

<style>
	.body {
		padding: 0 var(--space-4);
	}
	.body :global(.row) {
		padding-inline: 0;
	}
	.state {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		margin: var(--space-1) 0 0;
		font: calc(13.5px * var(--ui-scale)) / 1.4 var(--sans);
		color: var(--ink);
	}
	svg {
		flex: none;
		width: calc(15px * var(--ui-scale));
		height: calc(15px * var(--ui-scale));
		fill: none;
		stroke: currentColor;
		stroke-width: 1.5;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.state > svg {
		width: max(15px * var(--ui-scale), var(--icon-col));
		margin-right: calc(var(--icon-gap) - var(--space-2));
	}
	.info {
		display: inline-block;
		width: calc(13px * var(--ui-scale));
		height: calc(13px * var(--ui-scale));
		margin-right: 4px;
		vertical-align: -2px;
		stroke-width: 1.25;
		opacity: 0.8;
	}
	.dot {
		fill: currentColor;
		stroke: none;
	}
	.btns {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
		margin-top: var(--space-2);
	}
	.lead {
		font: calc(12.5px * var(--ui-scale)) var(--sans);
		color: var(--muted);
	}
	.fine {
		margin: 6px 0 0;
		font: calc(12px * var(--ui-scale)) / 1.5 var(--sans);
		color: var(--muted);
	}
	.code {
		margin: var(--space-3) 0 var(--space-1);
		padding: 14px 10px;
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--ground);
		font: 500 calc(17px * var(--ui-scale)) / 1.7 var(--mono);
		letter-spacing: 0.06em;
		text-align: center;
		user-select: all;
	}
	.field {
		box-sizing: border-box;
		width: 100%;
		height: 40px;
		margin-top: 10px;
		padding: 0 12px;
		border: 1.5px solid var(--ink);
		border-radius: var(--radius-sm);
		background: none;
		color: var(--ink);
		font-family: var(--mono);
	}
	.field.bad {
		border-color: var(--bad);
	}
	.field:focus-visible {
		outline: 2px solid var(--sage);
		outline-offset: 1px;
	}
	/* Leave the font size to base.css on a touch screen. */
	@media (pointer: fine) {
		.field {
			font-size: calc(12.5px * var(--ui-scale));
		}
	}
	.ask {
		margin: var(--space-3) 0 0;
		font: calc(13.5px * var(--ui-scale)) / 1.5 var(--sans);
		color: var(--ink);
	}
	.wait {
		margin: var(--space-1) 0 0;
		font: calc(12.5px * var(--ui-scale)) / 1.5 var(--sans);
		color: var(--muted);
	}
	.trouble {
		display: flex;
		gap: 10px;
		margin: var(--space-1) 0 10px;
		padding: 10px 12px 11px;
		border-radius: var(--radius-sm);
		background: color-mix(in srgb, var(--brass) 14%, var(--surface));
		font: calc(13.5px * var(--ui-scale)) / 1.45 var(--sans);
		color: var(--ink);
	}
	.state + .trouble {
		margin-top: 10px;
	}
	.trouble > :global(svg) {
		width: 16px;
		height: 16px;
		margin-top: 2px;
		color: var(--brass);
		stroke-width: 1.6;
	}
	.trouble b {
		display: block;
		font-weight: 600;
	}
	.trouble p {
		margin: 3px 0 0;
	}
	.trouble ol {
		margin: 6px 0 0;
		padding-left: 18px;
	}
	.explain {
		max-width: 62ch;
		font: calc(15px * var(--ui-scale)) / 1.6 var(--serif);
	}
	.explain p {
		margin: 0;
	}
	.explain ul {
		margin: var(--space-2) 0 0;
		padding-left: 1.2em;
	}
	.explain li + li {
		margin-top: var(--space-1);
	}
</style>
