/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { defineComponent, h, nextTick, ref } from 'vue';
import MkPostForm from '@/components/MkPostForm.vue';
import TagPage from '@/pages/tag.vue';
import { i18n } from '@/i18n.js';
import { miLocalStorage } from '@/local-storage.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const user = vi.hoisted(() => ({
	id: 'user-1', username: 'user-1', policies: { noteDraftLimit: 0, canScheduleNote: false },
}));
const hashtagPreferences = vi.hoisted(() => ({ postFormWithHashtags: true, postFormHashtags: 'personal-tag' }));

vi.mock('@/preferences.js', () => ({ prefer: {
	s: { rememberNoteVisibility: false, defaultNoteVisibility: 'home', defaultNoteLocalOnly: false, dimension: 0 },
} }));
vi.mock('@/store.js', async () => {
	const { reactive, ref, toRef } = await import('vue');
	const settings = reactive(hashtagPreferences);
	return { store: {
		s: { showPreview: false, reactionAcceptance: null },
		r: { tl: ref(null), tips: ref({ postForm: true }) },
		model: <K extends keyof typeof settings>(key: K) => toRef(settings, key),
		set: <K extends keyof typeof settings>(key: K, value: (typeof settings)[K]) => { settings[key] = value; },
	} };
});
vi.mock('@/i.js', () => ({ ensureSignin: () => user, $i: user, incNotesCount: vi.fn(), notesCount: 2 }));
vi.mock('@/instance.js', () => ({ instance: { maxNoteTextLength: 3000 } }));
vi.mock('@/page.js', () => ({ definePage: vi.fn() }));
vi.mock('@/plugin.js', () => ({ getPluginHandlers: () => [] }));
vi.mock('@/utility/paginator.js', () => ({ Paginator: class { reload() {} } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/show-moved-dialog.js', () => ({ showMovedDialog: vi.fn() }));
vi.mock('@/accounts.js', () => ({}));
vi.mock('@/utility/drive.js', () => ({}));
vi.mock('@/utility/achievements.js', () => ({ claimAchievement: vi.fn() }));
vi.mock('@/utility/mfm-function-picker.js', () => ({}));
vi.mock('@/utility/tour.js', () => ({}));
vi.mock('@/tips.js', () => ({}));
vi.mock('@/utility/autocomplete.js', () => ({ Autocomplete: class { detach() {} } }));
vi.mock('@/composables/use-uploader.js', async () => {
	const { ref } = await import('vue');
	return { useUploader: () => ({
		items: ref([]), uploading: ref(false), allItemsUploaded: ref(true),
		events: { on: vi.fn() }, reset: vi.fn(), dispose: vi.fn(),
	}) };
});
vi.mock('@/components/MkUploaderItems.vue', () => ({ default: {} }));
vi.mock('@/components/MkNotePreview.vue', () => ({ default: {} }));
vi.mock('@/components/MkPostFormAttaches.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkPollEditor.vue', () => ({ default: {} }));
vi.mock('@/components/MkNoteSimple.vue', () => ({ default: {} }));
vi.mock('@/components/MkRippleEffect.vue', () => ({ default: {} }));
vi.mock('@/components/MkButton.vue', () => ({ default: defineComponent({
	setup(_, { slots }) {
		return () => h('button', slots.default?.());
	},
}) }));
vi.mock('@/components/MkNotesTimeline.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkWaitingDialog.vue', () => ({ default: {} }));
vi.mock('@/components/MkPageWindow.vue', () => ({ default: {} }));
vi.mock('@/components/MkToast.vue', () => ({ default: {} }));
vi.mock('@/components/MkDialog.vue', () => ({ default: {} }));
vi.mock('@/components/MkPopupMenu.vue', () => ({ default: {} }));
vi.mock('@/components/MkContextMenu.vue', () => ({ default: {} }));
vi.mock('@/components/MkEmojiPickerWindow.vue', () => ({ default: {} }));
vi.mock('@/components/MkModal.vue', () => ({ default: defineComponent({
	emits: ['closed'],
	setup(_, { emit, expose, slots }) {
		expose({ close: () => emit('closed') });
		return () => h('div', slots.default?.());
	},
}) }));

const draftKey = 'postFormState:["user-1",null,null,null]';
const draft = {
	text: 'Saved text', visibility: 'followers', localOnly: false, dimension: 0, files: [], visibleUsers: [],
	withHashtags: false, hashtags: 'old-tag',
};
const renderOptions = {
	global: {
		stubs: {
			MkAvatar: true, MkEllipsis: true, Mfm: true, MkAcct: true, MkTime: true, I18n: true, MkTip: true,
			PageWithHeader: { template: '<div><slot/><slot name="footer"/></div>' },
		},
		directives: { tooltip: {}, 'click-anime': {} },
	},
};

afterEach(() => {
	cleanup();
	os.popups.value = [];
	vi.mocked(misskeyApi).mockReset();
	miLocalStorage.removeItem(draftKey);
	miLocalStorage.removeItem('hashtags');
	hashtagPreferences.postFormWithHashtags = true;
	hashtagPreferences.postFormHashtags = 'personal-tag';
});

test('posts with the requested hashtag on the first and subsequent opens of the tag page composer', async () => {
	miLocalStorage.setItem(draftKey, JSON.stringify(draft));
	vi.mocked(misskeyApi).mockResolvedValue(undefined);
	const page = render(defineComponent({
		setup: () => () => [
			h(TagPage, { tag: 'requested-tag' }),
			...os.popups.value.map(popup => h(popup.component, { ...popup.props, onClosed: popup.events.closed, key: popup.id })),
		],
	}), renderOptions);

	for (const firstOpen of [true, false]) {
		await fireEvent.click(page.getByRole('button', { name: i18n.ts.postToHashtag }));
		const textarea = await page.findByTestId<HTMLTextAreaElement>('post-form-text');
		if (firstOpen) {
			await waitFor(() => expect(textarea.value).toBe(draft.text));
		} else {
			expect(textarea.value).toBe('');
			await fireEvent.update(textarea, 'New text');
		}

		const hashtags = page.getByPlaceholderText<HTMLInputElement>(i18n.ts.hashtags);
		expect(hashtags.value).toBe('requested-tag');
		expect(hashtags.style.display).toBe('');
		await fireEvent.click(page.getByTestId('post-form-submit'));
		expect(misskeyApi).toHaveBeenLastCalledWith('notes/create', expect.objectContaining({
			text: firstOpen ? 'Saved text #requested-tag' : 'New text #requested-tag',
			visibility: firstOpen ? 'followers' : 'home',
		}), undefined);
		await waitFor(() => expect(page.queryByTestId('post-form-text')).toBeNull());
		expect(miLocalStorage.getItem(draftKey)).toBeNull();
	}
	expect(misskeyApi).toHaveBeenCalledTimes(2);
	expect(hashtagPreferences).toEqual({ postFormWithHashtags: true, postFormHashtags: 'personal-tag' });
});

test.each([
	{ initialHashtags: undefined, expectedHashtags: 'old-tag' },
	{ initialHashtags: 'requested-tag', expectedHashtags: 'requested-tag' },
])('keeps $expectedHashtags after posting and clears it on reset', async ({ initialHashtags, expectedHashtags }) => {
	miLocalStorage.setItem(draftKey, JSON.stringify({ ...draft, withHashtags: true }));
	vi.mocked(misskeyApi).mockResolvedValue(undefined);
	const form = ref<InstanceType<typeof MkPostForm>>();
	const onPosted = vi.fn();
	const page = render(defineComponent({
		setup: () => () => h(MkPostForm, { ref: form, autofocus: false, initialHashtags, onPosted }),
	}), renderOptions);

	const textarea = page.getByTestId<HTMLTextAreaElement>('post-form-text');
	const hashtags = page.getByPlaceholderText<HTMLInputElement>(i18n.ts.hashtags);
	await waitFor(() => expect(textarea.value).toBe(draft.text));
	expect(hashtags.value).toBe(expectedHashtags);
	expect(hashtags.style.display).toBe('');

	await fireEvent.click(page.getByTestId('post-form-submit'));
	await waitFor(() => expect(onPosted).toHaveBeenCalledTimes(1));
	expect(hashtags.value).toBe(expectedHashtags);
	expect(hashtags.style.display).toBe('');

	await fireEvent.update(textarea, 'Next draft');
	expect(miLocalStorage.getItemAsJson(draftKey)).toMatchObject({ text: 'Next draft', hashtags: expectedHashtags });
	form.value?.clear();
	await nextTick();

	expect(hashtags.value).toBe('');
	expect(hashtags.style.display).toBe('none');
	expect(miLocalStorage.getItem(draftKey)).toBeNull();
});
