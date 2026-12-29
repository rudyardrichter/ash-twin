import { afterEach, describe, expect, it } from 'vitest';

import { keepChars, releaseField } from './dom';

let host: HTMLElement | null = null;

function page(): { field: HTMLInputElement; button: HTMLButtonElement; other: HTMLElement } {
	host = document.createElement('div');
	host.innerHTML = '<input class="field" /><button>b</button><textarea></textarea>';
	document.body.append(host);
	addEventListener('mousedown', releaseField);
	const field = host.querySelector<HTMLInputElement>('.field')!;
	field.focus();
	return { field, button: host.querySelector('button')!, other: host.querySelector('textarea')! };
}

const press = (el: Element) =>
	el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));

afterEach(() => {
	removeEventListener('mousedown', releaseField);
	host?.remove();
	host = null;
});

describe('releaseField', () => {
	it('lets go of a focused field when a click lands on a button or bare page', () => {
		const { field, button } = page();
		press(button);
		expect(document.activeElement).not.toBe(field);
		field.focus();
		press(document.body);
		expect(document.activeElement).not.toBe(field);
	});

	it('keeps it when the click is on a field, or a handler claimed the click', () => {
		const { field, button, other } = page();
		press(other);
		press(field);
		expect(document.activeElement).toBe(field);
		button.addEventListener('mousedown', (e) => e.preventDefault(), { once: true });
		press(button);
		expect(document.activeElement).toBe(field);
	});
});

describe('keepChars', () => {
	const digits = (s: string) => s.replace(/\D/g, '');

	function typed(value: string, caret: number): HTMLInputElement {
		host = document.createElement('div');
		host.innerHTML = '<input />';
		document.body.append(host);
		const field = host.querySelector('input')!;
		field.value = value;
		field.setSelectionRange(caret, caret);
		return field;
	}

	it('leaves the caret after the last kept character, not one place on', () => {
		const field = typed('12x34', 3);
		expect(keepChars(field, digits)).toBe('1234');
		expect(field.value).toBe('1234');
		expect([field.selectionStart, field.selectionEnd]).toEqual([2, 2]);
	});

	it('counts every drop ahead of the caret, and none behind it', () => {
		const field = typed('a1b2|3', 4);
		expect(keepChars(field, digits)).toBe('123');
		expect(field.selectionStart).toBe(2);
	});

	it('leaves a field with nothing to drop alone', () => {
		const field = typed('123', 1);
		expect(keepChars(field, digits)).toBe('123');
		expect(field.selectionStart).toBe(1);
	});
});
