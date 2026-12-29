<script lang="ts">
	import { onMount } from 'svelte';

	import { resolve } from '$app/paths';

	import { recordError } from '$lib/report/errors';
	import { notifyError, notifySuccess } from '$lib/haptics';

	import { hearAsks } from '$lib/api/feed';
	import { admit, type Enrolled, type Refused } from '$lib/auth/admit';
	import { AuthError, immediateSupported, type InvitePreview, type User } from '$lib/auth/apert';
	import AuthFrame from '$lib/auth/AuthFrame.svelte';
	import { type Attempt, auth, describe, detailOf } from '$lib/auth/auth';
	import { deviceUnsent } from '$lib/auth/remembered';
	import Stranger from '$lib/auth/Stranger.svelte';
	import type { AskShown } from '$lib/keys/ask';
	import { ENCRYPTION, keys } from '$lib/keys/state.svelte';

	type Offer = 'continue' | 'both' | 'signin';
	type Next = '/' | '/welcome';

	type Invite =
		| { step: 'checking' }
		| { step: 'invited'; preview: InvitePreview }
		| { step: 'link'; preview: InvitePreview; offer: Offer }
		| { step: 'here' }
		/** Signed in as the invite's person, on a device that isn't set up. */
		| { step: 'unset'; preview: InvitePreview }
		/** The page goes to `to` when the device is set up. */
		| { step: 'ask'; to: Next; shown: AskShown }
		| { step: 'dead'; error: string; used?: boolean }
		/** Enrolled or signed in, and then signed out again by `admit`. */
		| { step: 'stranger'; refused: Refused };

	/** Codes that mean this invite can never be used, so no retry is offered. */
	const DEAD = new Set(['not_found', 'invite_expired', 'invite_used', 'user_disabled']);

	let invite = $state<Invite>({ step: 'checking' });
	const dead = (err: unknown): Invite => ({
		step: 'dead',
		error: describe(err),
		used: err instanceof AuthError && err.code === 'invite_used'
	});
	let attempt = $state<Attempt>({ step: 'idle' });
	let token = '';

	/** Lets a reload retry after the hash is cleared. */
	const KEY = 'ashtwin:invite';

	function stash(value: string | null) {
		try {
			if (value) sessionStorage.setItem(KEY, value);
			else sessionStorage.removeItem(KEY);
		} catch {
			// Storage blocked; only a reload loses the invite.
		}
	}

	function stashed(): string {
		try {
			return sessionStorage.getItem(KEY) ?? '';
		} catch {
			return '';
		}
	}

	type AskModule = typeof import('$lib/keys/ask');
	let unwatch = () => {};
	let left = false;

	/** No strip has read the keys on this page. False when the read fails; the
	    KeyStrip on the notes page then says what to do. */
	async function needsSetup(): Promise<boolean> {
		if (!ENCRYPTION) return false;
		try {
			await (await import('$lib/keys/sync')).readKeys();
			return keys.needsSetup;
		} catch {
			return false;
		}
	}

	function watch(m: AskModule, to: Next) {
		unwatch();
		if (left) return;
		// This page follows no notes. With no frame, each step of the ask waits for
		// the `TICK_MS` timer in $lib/keys/ask.ts.
		const unhear = hearAsks(() => void m.readAsks());
		const stop = m.watchAsk((shown) => {
			attempt = { step: 'idle' };
			if (shown.is === 'failed') void notifyError();
			// With no ask and no setup, the session has ended, and the app shows the sign-in.
			if (shown.is === 'idle') location.replace('/');
			else if (shown.is === 'done') location.replace(to);
			else invite = { step: 'ask', to, shown };
		});
		unwatch = () => {
			stop();
			unhear();
		};
	}

	async function startAsk(to: Next, passkey: Enrolled | null) {
		const m = await import('$lib/keys/ask');
		await m.startAsk(passkey);
		watch(m, to);
	}

	async function resumed(): Promise<boolean> {
		try {
			const c = await (await import('$lib/keys/sync')).chain();
			if (!(await c?.db.get('ask'))) return false;
			const m = await import('$lib/keys/ask');
			if (!(await m.resumeAsk())) return false;
			// An enroll would have gone to `/welcome`, which sends a person with a color to `/`.
			watch(m, '/');
			return true;
		} catch (err) {
			recordError('the ask did not go on', err);
			return false;
		}
	}

	async function show(preview: InvitePreview, me: Promise<User | null>) {
		if (preview.purpose !== 'link') {
			invite = { step: 'invited', preview };
		} else if ((await me)?.handle === preview.handle) {
			stash(null);
			invite = (await needsSetup()) ? { step: 'unset', preview } : { step: 'here' };
		} else {
			invite = { step: 'link', preview, offer: 'continue' };
		}
	}

	function check() {
		if (!token) {
			invite = { step: 'dead', error: 'This invite link is incomplete. Open the whole link.' };
		} else if (!auth.supported()) {
			invite = { step: 'dead', error: 'This browser cannot create passkeys.' };
		} else {
			const me = auth.me().then(
				(answer) => answer?.user ?? null,
				() => null
			);
			auth.inspectInvite(token).then(
				(preview) => show(preview, me),
				(err: unknown) => {
					if (err instanceof AuthError && DEAD.has(err.code)) stash(null);
					invite = dead(err);
				}
			);
		}
	}

	onMount(() => {
		token = location.hash.slice(1) || stashed();
		stash(token);
		// The token signs in whoever has it until it's used, so it must not stay
		// in the address bar or the history.
		history.replaceState(history.state, '', location.pathname);
		// A reload during the ask has no invite left.
		if (ENCRYPTION && !token) void resumed().then((asks) => asks || check());
		else check();
		return () => {
			left = true;
			unwatch();
		};
	});

	/** When this returns false, `admit` has ended the session. */
	async function admitted(user: User, enrolled?: (passkey: Enrolled) => void): Promise<boolean> {
		const refused = await admit(user, await deviceUnsent(), enrolled);
		if (refused) invite = { step: 'stranger', refused };
		return refused === null;
	}

	async function enter(user: User, to: Next) {
		if (await admitted(user)) location.replace(to);
	}

	/** When the ask doesn't start, the KeyStrip on the notes page says what to do. */
	async function enterLinked(user: User, to: Next, enrolled: boolean) {
		let passkey: Enrolled | null = null;
		const take = enrolled ? (made: Enrolled) => (passkey = made) : undefined;
		if (!(await admitted(user, take))) return;
		try {
			if (await needsSetup()) return await startAsk(to, passkey);
		} catch (err) {
			recordError('the ask did not start', err);
		}
		location.replace(to);
	}

	async function setUp(to: Next) {
		attempt = { step: 'busy' };
		try {
			await startAsk(to, null);
		} catch (err) {
			recordError('the ask did not start', err);
			attempt = { step: 'failed', error: 'Something went wrong. Try again.' };
		}
	}

	function failed(err: unknown) {
		void notifyError();
		const code = err instanceof AuthError ? err.code : '';
		attempt = { step: 'idle' };
		if (DEAD.has(code)) {
			stash(null);
			invite = dead(err);
		} else if (invite.step === 'link' && code === 'credential_exists') {
			invite = { ...invite, offer: 'signin' };
		} else {
			if (invite.step === 'link' && invite.offer === 'continue')
				invite = { ...invite, offer: 'both' };
			attempt = { step: 'failed', error: describe(err), detail: detailOf(err) };
		}
	}

	async function enroll() {
		attempt = { step: 'busy' };
		const linked = invite.step === 'link';
		try {
			const user = await auth.enroll(token);
			stash(null);
			void notifySuccess();
			await (linked ? enterLinked(user, '/welcome', true) : enter(user, '/welcome'));
		} catch (err) {
			failed(err);
		}
	}

	async function arrive(user: User, preview: InvitePreview) {
		if (user.handle !== preview.handle) {
			// Another person's session stays.
			if (await admitted(user)) {
				const line = `That passkey is for @${user.handle}. Use one for @${preview.handle}.`;
				failed(new AuthError(0, 'other_account', line));
			}
			return;
		}
		stash(null);
		void notifySuccess();
		await enterLinked(user, '/', false);
	}

	async function signIn(preview: InvitePreview) {
		attempt = { step: 'busy' };
		try {
			await arrive(await auth.login(), preview);
		} catch (err) {
			failed(err);
		}
	}

	async function proceed(preview: InvitePreview) {
		attempt = { step: 'busy' };
		if (await immediateSupported()) {
			try {
				return await arrive(await auth.login({ immediate: true }), preview);
			} catch (err) {
				// The device has no passkey for the site, or the person closed the
				// prompt; the browser gives one error for both.
				if (!(err instanceof AuthError && err.code === 'cancelled')) return failed(err);
			}
		}
		await enroll();
	}
</script>

{#snippet problem()}
	{#if attempt.step === 'failed' && attempt.error}<p class="error" role="alert">
			{attempt.error}{#if attempt.detail}<small class="detail">{attempt.detail}</small>{/if}
		</p>{/if}
{/snippet}

{#snippet head(title: string)}
	<hgroup>
		<p class="stepno">One more step</p>
		<h1>{title}</h1>
	</hgroup>
{/snippet}

<AuthFrame>
	{#if invite.step === 'invited'}
		<p>
			You were invited as <strong>{invite.preview.display_name}</strong>
			(@{invite.preview.handle}).
		</p>
		<button
			type="button"
			class="primary"
			disabled={attempt.step === 'busy'}
			onclick={() => void enroll()}
		>
			Create a passkey on this device
		</button>
		{@render problem()}
	{:else if invite.step === 'link'}
		{@const { preview, offer } = invite}
		{@const busy = attempt.step === 'busy'}
		<h1>Add this device</h1>
		<p>
			You're signing in as <strong>{preview.display_name}</strong>
			(@{preview.handle}).
		</p>
		{#if offer === 'continue'}
			<button type="button" class="primary" disabled={busy} onclick={() => void proceed(preview)}>
				Continue
			</button>
		{:else}
			{#if offer === 'signin'}<p role="alert">Your passkey is already on this device.</p>{/if}
			<button type="button" class="primary" disabled={busy} onclick={() => void signIn(preview)}>
				Sign in with a passkey
			</button>
			{#if offer === 'both'}
				<button type="button" class="primary second" disabled={busy} onclick={() => void enroll()}>
					Create a passkey on this device
				</button>
			{/if}
		{/if}
		{@render problem()}
	{:else if invite.step === 'here'}
		<h1>Add this device</h1>
		<p>This device is already signed in.</p>
		<!-- The root layout only starts the app when it mounts on an app page, so
		     this link must do a full page load. -->
		<a class="primary" href={resolve('/')} data-sveltekit-reload>Open your notes</a>
	{:else if invite.step === 'unset'}
		<h1>Set up this device</h1>
		<p>
			You are signed in as <strong>{invite.preview.display_name}</strong>
			(@{invite.preview.handle}). This sets up encryption on this device.
		</p>
		<button
			type="button"
			class="primary"
			disabled={attempt.step === 'busy'}
			onclick={() => void setUp('/')}
		>
			Set up this device
		</button>
		{@render problem()}
	{:else if invite.step === 'ask'}
		{@const { shown, to } = invite}
		{#if shown.is === 'asking'}
			{@render head('Type this code on your other device')}
			<p class="code">{shown.digits.slice(0, 3)} {shown.digits.slice(3)}</p>
			<p class="wait">Waiting for your other device.</p>
			{#if shown.line}<p class="error" role="alert">{shown.line}</p>{/if}
		{:else if shown.is === 'failed'}
			{@render head('Set up this device')}
			<p class="error" role="alert">{shown.line}</p>
			{#if shown.why === 'ended'}
				<button
					type="button"
					class="primary"
					disabled={attempt.step === 'busy'}
					onclick={() => void setUp(to)}
				>
					Set up this device
				</button>
				{@render problem()}
			{:else}
				<a class="primary" href={resolve('/')} data-sveltekit-reload>Open your notes</a>
			{/if}
		{/if}
	{:else if invite.step === 'stranger'}
		<Stranger refused={invite.refused} onsignedin={(user) => void enter(user, '/')} />
	{:else if invite.step === 'dead'}
		{#if invite.used}
			<p class="error" role="alert">
				{invite.error} If you already used it, <a href={resolve('/login')}>sign in</a> instead.
			</p>
		{:else}
			<p class="error" role="alert">{invite.error}</p>
			<a class="link" href={resolve('/login')}>Sign in</a>
		{/if}
	{/if}
</AuthFrame>

<style>
	h1 {
		margin: 0;
		font: 500 calc(1.25rem * var(--ui-scale)) var(--sans);
	}
	hgroup {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}
	.stepno {
		font: calc(0.6875rem * var(--ui-scale)) var(--mono);
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.code {
		padding: var(--space-3);
		border: 1px solid var(--hairline);
		border-radius: var(--radius-sm);
		background: var(--surface);
		font: 500 var(--text-xl) / 1.7 var(--mono);
		letter-spacing: 0.06em;
		text-align: center;
	}
	.wait {
		font-size: var(--text-sm);
		color: var(--muted);
	}
	a.primary {
		display: flex;
		align-items: center;
		justify-content: center;
		text-decoration: none;
	}
	/* `button` raises this above AuthFrame's `.primary` rule. */
	button.primary.second {
		color: var(--ink);
		background: none;
		border: 1px solid var(--hairline);
	}
</style>
