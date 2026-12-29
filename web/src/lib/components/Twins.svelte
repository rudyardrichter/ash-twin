<script lang="ts">
	import { prefersReducedMotion } from 'svelte/motion';

	import { prefs } from '$lib/app/prefs.svelte';
	import {
		EMBER_X,
		idle,
		loopTime,
		startTurn,
		STILL,
		syncTurn,
		twinsAt,
		VIEW_BOX
	} from '$lib/twins';

	let { off = prefs.twins === 'off' }: { off?: boolean } = $props();

	const id = $props.id();
	let svg = $state<SVGSVGElement | null>(null);
	let t = $state(loopTime(Date.now()));
	const still = $derived(prefersReducedMotion.current || off);
	const s = $derived(still ? STILL : twinsAt(t));

	$effect(() => {
		if (!svg || still) return;
		const turn = startTurn(svg);
		let frame = 0;
		let timer = 0;
		const tick = () => {
			const now = loopTime(Date.now());
			t = now;
			const wait = idle(now);
			if (wait === 0) {
				frame = requestAnimationFrame(tick);
				return;
			}
			syncTurn(turn);
			timer = window.setTimeout(tick, wait * 1000);
		};
		tick();
		return () => {
			turn.cancel();
			cancelAnimationFrame(frame);
			clearTimeout(timer);
		};
	});
</script>

<span class="twins" role="img" aria-label="Ash Twin" data-tip="Ash Twin">
	<svg bind:this={svg} viewBox={VIEW_BOX} aria-hidden="true">
		<clipPath id="{id}-sand">
			<rect x={s.from} y="-100" width={s.to - s.from} height="200" rx="60" />
		</clipPath>
		<g opacity={s.opacity} transform="translate({-s.pivot} 0)">
			<path class="sand" d={s.column} clip-path="url(#{id}-sand)" />
			<circle class="ash" r={s.ashR} />
			<circle class="ember" cx={EMBER_X} r={s.emberR} />
		</g>
	</svg>
</span>
