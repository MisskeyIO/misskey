/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, assert, beforeAll, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/vue';
import { defineComponent, h, nextTick, toHandlers } from 'vue';
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';
import * as os from '@/os.js';

const state = vi.hoisted(() => ({
	user: { id: 'user-1', username: 'user-1', isSilenced: false, policies: { noteDraftLimit: 0, canScheduleNote: false } },
}));

vi.mock('@/preferences.js', async () => {
	const { ref } = await import('vue');
	return {
		prefer: {
			s: { animation: false, menuStyle: 'auto', rememberNoteVisibility: false, defaultNoteLocalOnly: false, dimension: 0 },
			r: {
				emojiPalettes: ref([{ id: 'palette-1', emojis: ['⭐'] }]),
				emojiPaletteForMain: ref(null),
				emojiPickerScale: ref(1),
				emojiPickerWidth: ref(1),
				emojiPickerHeight: ref(1),
			},
		},
	};
});
vi.mock('@/store.js', async () => {
	const { ref } = await import('vue');
	return {
		store: {
			s: { showPreview: false, reactionAcceptance: null },
			r: { tl: ref(null), tips: ref({ postForm: true }), recentlyUsedEmojis: ref([]) },
			model: (key: string) => ref(key === 'postFormWithHashtags' ? false : ''),
		},
	};
});
vi.mock('@/i.js', () => ({ $i: state.user, ensureSignin: () => state.user }));
vi.mock('@/instance.js', () => ({ instance: { maxNoteTextLength: 3000 } }));
vi.mock('@/plugin.js', () => ({ getPluginHandlers: () => [] }));
vi.mock('@/router.js', () => ({ useRouter: () => ({}) }));
vi.mock('@/accounts.js', () => ({}));
vi.mock('@/utility/please-login.js', () => ({ pleaseLogin: async () => true }));
vi.mock('@/utility/show-moved-dialog.js', () => ({ showMovedDialog: vi.fn() }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/drive.js', () => ({}));
vi.mock('@/utility/achievements.js', () => ({}));
vi.mock('@/utility/mfm-function-picker.js', () => ({}));
vi.mock('@/utility/tour.js', () => ({}));
vi.mock('@/tips.js', () => ({}));
vi.mock('@/utility/autocomplete.js', () => ({ Autocomplete: class { detach() {} } }));
vi.mock('@/utility/device-kind.js', () => ({ deviceKind: 'smartphone' }));
vi.mock('@/utility/haptic.js', () => ({ haptic: vi.fn() }));
vi.mock('@/composables/use-uploader.js', async () => {
	const { ref } = await import('vue');
	return { useUploader: () => ({
		items: ref([]),
		uploading: ref(false),
		allItemsUploaded: ref(true),
		events: { on: vi.fn() },
		reset: vi.fn(),
		abortAll: vi.fn(),
		dispose: vi.fn(),
	}) };
});
vi.mock('@/custom-emojis.js', async () => {
	const { ref } = await import('vue');
	return { customEmojis: ref([]), customEmojisMap: new Map(), customEmojiCategories: ref([]) };
});
vi.mock('@/components/MkWaitingDialog.vue', () => ({ default: {} }));
vi.mock('@/components/MkPageWindow.vue', () => ({ default: {} }));
vi.mock('@/components/MkToast.vue', () => ({ default: {} }));
vi.mock('@/components/MkDialog.vue', () => ({ default: {} }));
vi.mock('@/components/MkPopupMenu.vue', () => ({ default: {} }));
vi.mock('@/components/MkContextMenu.vue', () => ({ default: {} }));
vi.mock('@/components/MkUploaderItems.vue', () => ({ default: {} }));
vi.mock('@/components/MkNotePreview.vue', () => ({ default: {} }));
vi.mock('@/components/MkPostFormAttaches.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkPollEditor.vue', () => ({ default: {} }));
vi.mock('@/components/MkNoteSimple.vue', () => ({ default: {} }));
vi.mock('@/components/MkRippleEffect.vue', () => ({ default: {} }));
vi.mock('@/components/MkEmojiPicker.section.vue', () => ({ default: { render: () => null } }));

beforeAll(async () => {
	// Use the insertion library's setRangeText fallback in happy-dom.
	Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
	await import('@/components/MkVisibilityPicker.vue');
});

afterAll(() => {
	Reflect.deleteProperty(document, 'execCommand');
});

afterEach(async () => {
	for (const popup of os.popups.value) popup.events.closed?.();
	await nextTick();
	cleanup();
});

function renderPopups() {
	return render(defineComponent({
		setup: () => () => [
			h('button', 'Timeline'),
			...os.popups.value.map(popup => h(popup.component, {
				key: popup.id,
				...popup.props,
				...toHandlers(popup.events),
			})),
		],
	}), {
		global: {
			stubs: { transition: false, MkAvatar: true, MkEllipsis: true, Mfm: true, MkAcct: true, MkTime: true, I18n: true, MkTip: true, MkEmoji: true, MkCustomEmoji: true },
			directives: { hotkey: () => {}, tooltip: () => {}, 'click-anime': () => {} },
		},
	});
}

test.each(['auto', 'popup'] as const)('keeps the post form open and inserts an emoji after changing visibility (%s)', async (menuStyle) => {
	prefer.s.menuStyle = menuStyle;
	const view = renderPopups();
	const postClosed = vi.fn();
	void os.post({ initialVisibility: 'public', initialText: 'draft text' }).then(postClosed);

	const textarea = await view.findByTestId<HTMLTextAreaElement>('post-form-text');
	const postBackdrop = view.getByTestId('bg');
	const postModal = postBackdrop.parentElement;
	assert(postModal);
	const postForm = within(postModal);
	const timeline = view.getByRole('button', { name: 'Timeline', hidden: true });
	const paletteButton = postModal.querySelector<HTMLButtonElement>('button:has(.ti-mood-happy)');
	assert(paletteButton);
	await fireEvent.click(paletteButton);

	const palette = view.container.querySelector<HTMLElement>('[data-focus-trap-interactable]');
	assert(palette);
	const emoji = palette.querySelector<HTMLButtonElement>('button[data-emoji="⭐"]');
	assert(emoji);
	expect(emoji.closest('[inert]')).toBeNull();

	await fireEvent.click(postForm.getByRole('button', { name: i18n.ts._visibility.public }));
	const [, visibilityBackdrop] = await waitFor(() => {
		const backdrops = view.getAllByTestId('bg');
		expect(backdrops).toHaveLength(2);
		return backdrops;
	});
	const visibilityModal = visibilityBackdrop.parentElement;
	assert(visibilityModal);
	expect(visibilityModal.className.includes('_drawer_')).toBe(menuStyle === 'auto');
	const home = within(visibilityModal).getByText(i18n.ts._visibility.home).closest('button');
	assert(home);
	expect(palette.inert).toBe(true);
	expect(postModal.inert).toBe(true);

	await fireEvent.click(home);
	await waitFor(() => expect(visibilityBackdrop.isConnected).toBe(false));
	expect(postForm.getByRole('button', { name: i18n.ts._visibility.home })).toBeTruthy();
	expect(postModal.inert).toBe(false);
	expect(timeline.inert).toBe(true);
	// A browser excludes inert descendants from hit testing. happy-dom dispatches synthetic events to them.
	expect(emoji.closest('[inert]')).toBeNull();

	textarea.setSelectionRange(5, 5);
	await fireEvent.pointerDown(emoji, { pointerType: 'touch' });
	await fireEvent.pointerUp(emoji, { pointerType: 'touch' });
	await fireEvent.click(emoji);

	expect(view.getByTestId('post-form-text')).toBe(textarea);
	expect(textarea.value).toBe('draft⭐ text');
	expect(postClosed).not.toHaveBeenCalled();

	await fireEvent.click(postBackdrop);
	await waitFor(() => expect(postClosed).toHaveBeenCalledOnce());
	expect(timeline.inert).toBe(false);

	const closePalette = palette.querySelector<HTMLButtonElement>('button:has(.ti-x)');
	assert(closePalette);
	await fireEvent.click(closePalette);
	await waitFor(() => expect(os.popups.value).toHaveLength(0));
});
