<!-- Show everything the server returns about the app, since the passkey prompt doesn't
     say what it approves. -->
<script lang="ts">
	import { onMount } from 'svelte';

	import {
		type Approval,
		approvalWarnings,
		AuthError,
		type ReturnTo,
		type User
	} from '$lib/auth/apert';
	import AuthFrame from '$lib/auth/AuthFrame.svelte';
	import { type Attempt, auth, describe, detailOf } from '$lib/auth/auth';
	import { notifyError, notifySuccess } from '$lib/haptics';

	type Request =
		| { step: 'checking' }
		| { step: 'asked'; ask: Approval }
		| { step: 'leaving'; to: ReturnTo }
		| { step: 'code'; code: string }
		| { step: 'denied' }
		| { step: 'dead'; error: string };

	let request = $state.raw<Request>({ step: 'checking' });
	let attempt = $state<Attempt>({ step: 'idle' });

	const query = location.search;

	function signIn() {
		const next = encodeURIComponent(location.pathname + query);
		location.replace(`/login?next=${next}`);
	}

	const signedOut = (err: unknown) => err instanceof AuthError && err.code === 'unauthenticated';

	function leave(to: ReturnTo) {
		request = { step: 'leaving', to };
		if (to.automatic) location.assign(to.url);
	}

	async function check() {
		try {
			const step = await auth.oauth.inspect(query);
			if ('return' in step) leave(step.return);
			else request = { step: 'asked', ask: step.ask };
		} catch (err) {
			if (signedOut(err)) return signIn();
			const bad = err instanceof AuthError && err.code === 'malformed';
			request = {
				step: 'dead',
				error: bad
					? "The app's request didn't work. Go back to the app and connect again."
					: describe(err)
			};
		}
	}

	async function attempting(run: () => Promise<void>) {
		attempt = { step: 'busy' };
		try {
			await run();
			attempt = { step: 'idle' };
		} catch (err) {
			if (signedOut(err)) return signIn();
			void notifyError();
			attempt = { step: 'failed', error: describe(err), detail: detailOf(err) };
		}
	}

	const approve = (ask: Approval) =>
		attempting(async () => {
			const done = await auth.oauth.approve(query, ask);
			void notifySuccess();
			if ('return' in done) leave(done.return);
			else request = { step: 'code', code: done.paste };
		});

	const deny = () =>
		attempting(async () => {
			const to = await auth.oauth.deny(query);
			if (to) leave(to);
			else request = { step: 'denied' };
		});

	const who = ({ handle, display_name }: Pick<User, 'handle' | 'display_name'>) =>
		`${display_name} (@${handle})`;

	function destination({ redirect_host, warnings }: Approval): string {
		if (redirect_host === null) return 'a code to paste into the app';
		if (warnings.includes('local_app')) return `an app on this computer (${redirect_host})`;
		return redirect_host;
	}

	function lasts(seconds: number): string {
		const days = Math.floor(seconds / 86_400);
		return days > 1 ? `${days} days` : `${Math.ceil(seconds / 3600)} hours`;
	}

	onMount(() => void check());
</script>

<AuthFrame>
	{#if request.step === 'asked'}
		{@const { ask } = request}
		<h1>Connect <bdi>{ask.client.name}</bdi> to Ash Twin?</h1>
		<p>{ask.description}</p>
		<dl>
			<dt>Made by</dt>
			<dd>{ask.client.host ?? 'your admin'}</dd>
			<dt>Takes you to</dt>
			<dd>{destination(ask)}</dd>
			<dt>Your account</dt>
			<dd>{who(ask.account)}</dd>
			<dt>Access lasts</dt>
			<dd>up to {lasts(ask.grant_expires_in)}</dd>
		</dl>
		{#each ask.warnings as warning (warning)}
			<p class="warning">{approvalWarnings[warning]}</p>
		{/each}
		<button
			type="button"
			class="primary"
			disabled={attempt.step === 'busy'}
			onclick={() => void approve(ask)}
		>
			Connect with a passkey
		</button>
		<button
			type="button"
			class="link"
			disabled={attempt.step === 'busy'}
			onclick={() => void deny()}
		>
			Don't connect
		</button>
		{#if attempt.step === 'failed' && attempt.error}
			<p class="error" role="alert">
				{attempt.error}{#if attempt.detail}<small class="detail">{attempt.detail}</small>{/if}
			</p>
		{/if}
	{:else if request.step === 'leaving'}
		{#if request.to.automatic}
			<p>Going back to the app…</p>
		{:else}
			<p>The app wasn't connected.</p>
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- the app's address, on another site -->
			<a class="link" href={request.to.url}>Go back to {request.to.host}</a>
		{/if}
	{:else if request.step === 'code'}
		<p>Paste this code into the app:</p>
		<p class="code">{request.code}</p>
	{:else if request.step === 'denied'}
		<p>The app wasn't connected. You can close this page.</p>
	{:else if request.step === 'dead'}
		<p class="error" role="alert">{request.error}</p>
	{/if}
</AuthFrame>

<style>
	h1 {
		margin: 0;
		font: 500 calc(1.125rem * var(--ui-scale)) / 1.35 var(--sans);
	}
	dl {
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: var(--space-1) var(--space-4);
		margin: 0;
		line-height: 1.5;
	}
	dt {
		color: var(--muted);
	}
	dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.warning {
		padding-left: var(--space-3);
		border-left: 2px solid var(--bad);
	}
	.code {
		font-family: var(--mono);
		overflow-wrap: anywhere;
		user-select: all;
	}
</style>
