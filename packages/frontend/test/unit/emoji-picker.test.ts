/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { nextTick, ref } from 'vue';
import MkEmojiPickerDialog from '@/components/MkEmojiPickerDialog.vue';

vi.mock('@/custom-emojis.js', () => {
	const emojis = [
		{ name: 'emoji_0', aliases: ['qq0'] },
		{ name: 'emoji_1', aliases: ['qq1'] },
		{ name: 'emoji_2', aliases: ['qq1'] },
		{ name: 'emoji_3', aliases: ['qq1'] },
	];

	return {
		customEmojis: ref(emojis),
		customEmojisMap: new Map(emojis.map(emoji => [emoji.name, emoji])),
		customEmojiCategories: ref([]),
	};
});
vi.mock('@/components/MkEmojiPicker.section.vue', () => ({ default: { render: () => null } }));
vi.mock('@/i.js', () => ({ $i: null }));
vi.mock('@/os.js', () => ({ claimZIndex: () => 100 }));
vi.mock('@/router.js', () => ({ useRouter: () => ({}) }));
vi.mock('@/store.js', () => ({
	store: {
		r: { recentlyUsedEmojis: ref([]) },
		s: { recentlyUsedEmojis: [], additionalUnicodeEmojiIndexes: {} },
		set: vi.fn(),
	},
}));
vi.mock('@/preferences.js', () => ({
	prefer: {
		r: { emojiPickerScale: ref(1), emojiPickerWidth: ref(1), emojiPickerHeight: ref(1) },
		s: { emojiPickerStyle: 'popup', animation: false },
	},
}));

function renderPicker() {
	const view = render(MkEmojiPickerDialog, {
		props: { asReactionPicker: true },
		global: {
			directives: { hotkey: () => {}, tooltip: () => {} },
			stubs: { transition: false, MkEmoji: true, MkCustomEmoji: true },
		},
	});

	return { ...view, search: view.getByRole<HTMLInputElement>('textbox') };
}

function typeQuery(search: HTMLInputElement, query: string) {
	search.value = query;
	search.dispatchEvent(new Event('input', { bubbles: true }));
}

function pressKey(key: string) {
	const target = document.activeElement;
	const keydown = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
	if (target?.dispatchEvent(keydown) && key === 'Enter' && target instanceof HTMLButtonElement) {
		// happy-dom does not run the browser's default button activation for Enter.
		target.click();
	}
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe('Emoji picker keyboard selection', () => {
	test('keeps the third search result focused when the opening timer would fire', async () => {
		vi.useFakeTimers();
		const { search, container, emitted } = renderPicker();
		search.focus();

		typeQuery(search, 'qq1');
		await nextTick();

		const results = container.querySelectorAll<HTMLButtonElement>('.result button:not(:disabled)');
		expect([...results].map(button => button.title)).toEqual(['emoji_1', 'emoji_2', 'emoji_3']);
		for (const button of results) {
			pressKey('Tab');
			// happy-dom does not perform sequential focus navigation for Tab.
			button.focus();
		}

		vi.advanceTimersByTime(10);
		pressKey('Enter');

		expect(emitted('done')).toEqual([[':emoji_3:']]);
	});

	test('uses the current search for Enter before the results render', async () => {
		const { search, getByTitle, emitted } = renderPicker();
		search.focus();
		typeQuery(search, 'qq0');
		await nextTick();
		expect(getByTitle('emoji_0')).toBeDefined();

		typeQuery(search, 'qq1');
		pressKey('Enter');

		expect(emitted('done')).toEqual([[':emoji_1:']]);
	});
});
