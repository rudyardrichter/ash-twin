import { flushSync, mount, unmount } from 'svelte';
import { userEvent } from 'vitest/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MACHINERY, PALETTE } from '$lib/app/color.svelte';

import ColorPicker from '$lib/components/ColorPicker.svelte';
// the slider's track and thumb are sized from --box-scale, which tokens.css sets
import '$lib/styles/tokens.css';

let target: HTMLElement | null = null;
let mounted: Record<string, unknown> | null = null;

function open(hue: number) {
	const onpick = vi.fn<(hue: number) => void>((h) => (props.hue = h));
	const props = $state({ hue, onpick, handle: 'ada', title: '@ada' });
	target = document.createElement('div');
	document.body.append(target);
	mounted = mount(ColorPicker, { target, props });
	flushSync();
	return { onpick, props };
}

const checked = () =>
	[...target!.querySelectorAll('[role="radio"][aria-checked="true"]')].map((el) =>
		el.getAttribute('aria-label')
	);
const slider = () => target!.querySelector<HTMLInputElement>('input[type="range"]');

function slideTo(raw: number) {
	const input = slider()!;
	input.value = String(raw);
	input.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}

afterEach(() => {
	if (mounted) void unmount(mounted);
	mounted = null;
	target?.remove();
	target = null;
});

describe('ColorPicker', () => {
	it('checks the preset in force and picks another at once', async () => {
		const { onpick } = open(170);
		expect(checked()).toEqual(['teal']);
		expect(slider()).toBeNull();
		await userEvent.click(target!.querySelector('[aria-label="violet"]')!);
		expect(onpick).toHaveBeenCalledExactlyOnceWith(270);
	});

	it('shows a hue off the palette as its own checked swatch, slider open', () => {
		open(187);
		expect(checked()).toEqual(['custom 187°']);
		expect(target!.querySelectorAll('[role="radio"]')).toHaveLength(PALETTE.length + 1);
		expect(slider()!.valueAsNumber).toBe(187);
		expect(target!.querySelector('.custom')).toBeNull();
	});

	it('leaves the machinery band off the track', async () => {
		open(170);
		await userEvent.click(target!.querySelector('.custom')!);
		expect(slider()!.max).toBe(String(359 - (MACHINERY.to - MACHINERY.from + 1)));
		slideTo(MACHINERY.from - 1);
		expect(checked()).toEqual([`custom ${MACHINERY.from - 1}°`]);
		slideTo(MACHINERY.from);
		expect(checked()).toEqual([`custom ${MACHINERY.to + 1}°`]);
		expect(slider()!.getAttribute('aria-valuetext')).toBe(`${MACHINERY.to + 1}°`);
	});

	it('previews while sliding and only picks on release', async () => {
		const { onpick } = open(170);
		await userEvent.click(target!.querySelector('.custom')!);
		slideTo(100);
		slideTo(101);
		expect(onpick).not.toHaveBeenCalled();
		expect(checked()).toEqual(['custom 101°']);
		expect(target!.querySelector<HTMLElement>('.picker')!.style.getPropertyValue('--hue')).toBe(
			'101'
		);
		slider()!.dispatchEvent(new Event('change', { bubbles: true }));
		expect(onpick).toHaveBeenCalledExactlyOnceWith(101);
	});

	it('drops an unreleased slide when a swatch is picked', async () => {
		open(170);
		await userEvent.click(target!.querySelector('.custom')!);
		slideTo(251);
		await userEvent.click(target!.querySelector('[aria-label="ochre"]')!);
		expect(checked()).toEqual(['ochre']);
	});

	it('keeps the slider through a drag across a preset, and saves on release', () => {
		const { onpick } = open(187);
		slideTo(190);
		expect(slider()).not.toBeNull();
		slider()!.dispatchEvent(new Event('change', { bubbles: true }));
		expect(onpick).toHaveBeenCalledExactlyOnceWith(190);
		expect(checked()).toEqual(['cyan']);
		expect(slider()).not.toBeNull();
	});

	it('follows a new hue in force over an unreleased slide', async () => {
		const { props } = open(170);
		await userEvent.click(target!.querySelector('.custom')!);
		slideTo(100);
		props.hue = 140;
		flushSync();
		expect(checked()).toEqual(['green']);
		expect(slider()!.valueAsNumber).toBe(140);
	});

	it('gives up focus when a pointer releases it, so the keys reach the panel', async () => {
		const { onpick } = open(187);
		await userEvent.click(slider()!, { position: { x: 4, y: 4 } });
		expect(onpick).toHaveBeenCalledOnce();
		expect(document.activeElement).not.toBe(slider());
	});

	it('crosses the machinery band under the arrow keys', async () => {
		const { onpick } = open(MACHINERY.from - 1);
		slider()!.focus();
		await userEvent.keyboard('{ArrowRight}');
		expect(onpick).toHaveBeenLastCalledWith(MACHINERY.to + 1);
		await userEvent.keyboard('{ArrowLeft}');
		expect(onpick).toHaveBeenLastCalledWith(MACHINERY.from - 1);
		expect(document.activeElement).toBe(slider());
	});
});
