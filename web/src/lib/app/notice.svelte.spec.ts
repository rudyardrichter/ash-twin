import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';

import NoticeText from '$lib/components/NoticeText.svelte';

import { notice } from './notice.svelte';

describe('notice', () => {
	afterEach(() => {
		vi.useRealTimers();
		notice.text = null;
	});

	it('clears the pending take-down with the message, for a surface opening', () => {
		vi.useFakeTimers();

		notice.flash('first');
		notice.clear();
		expect(notice.text).toBeNull();

		notice.text = 'set by a later surface';
		vi.advanceTimersByTime(4000);
		expect(notice.text).toBe('set by a later surface');
	});

	it('shows one message at a time and takes it down on its own', () => {
		vi.useFakeTimers();

		notice.flash('first');
		notice.flash('second');
		expect(notice.text).toBe('second');

		vi.advanceTimersByTime(3999);
		expect(notice.text).toBe('second');
		vi.advanceTimersByTime(1);
		expect(notice.text).toBeNull();
	});

	it('sets a note title apart, as text, in place of {title}', () => {
		notice.flash('{title} was deleted. Kept as a draft.', '<b>Tide</b> & pools');
		expect(notice.text).toBe('<b>Tide</b> & pools was deleted. Kept as a draft.');
		expect(notice.parts).toEqual([
			{ text: '<b>Tide</b> & pools', title: true },
			{ text: ' was deleted. Kept as a draft.', title: false }
		]);
		const target = document.createElement('div');
		document.body.append(target);
		const shown = mount(NoticeText, { target });
		flushSync();
		expect(target.querySelector('.title')?.textContent).toBe('<b>Tide</b> & pools');
		expect(target.querySelector('b')).toBeNull();
		expect(target.textContent).toBe(notice.text);
		void unmount(shown);
		target.remove();
	});

	it('leaves a message without a title as it was', () => {
		notice.flash("couldn't save note");
		expect(notice.parts).toEqual([{ text: "couldn't save note", title: false }]);
		notice.flash('no slot here', 'Title');
		expect(notice.text).toBe('no slot here');
	});
});
