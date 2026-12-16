/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { defineComponent, h } from 'vue';
import MkPostForm from '@/components/MkPostForm.vue';
import { i18n } from '@/i18n.js';
import { miLocalStorage } from '@/local-storage.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { appendHashtagsToText } from '@/utility/post-form-hashtags.js';

const user = vi.hoisted(() => ({
	id: 'me', username: 'me', policies: { noteDraftLimit: 0, canScheduleNote: false },
}));
const hashtagSettings = vi.hoisted(() => ({ postFormWithHashtags: false, postFormHashtags: '' }));

vi.mock('@/preferences.js', () => ({ prefer: { s: { rememberNoteVisibility: false, defaultNoteVisibility: 'public', defaultNoteLocalOnly: false, dimension: 0 } } }));
vi.mock('@/store.js', async () => {
	const { reactive, ref, toRef } = await import('vue');
	const settings = reactive(hashtagSettings);
	return { store: {
		s: { showPreview: false, reactionAcceptance: null },
		r: { tl: ref(null), tips: ref({ postForm: true }) },
		model: <K extends keyof typeof settings>(key: K) => toRef(settings, key),
	} };
});
vi.mock('@/i.js', () => ({ ensureSignin: () => user, $i: user, incNotesCount: vi.fn(), notesCount: 2 }));
vi.mock('@/instance.js', () => ({ instance: { maxNoteTextLength: 3000 } }));
vi.mock('@/plugin.js', () => ({ getPluginHandlers: () => [] }));
vi.mock('@/os.js', () => ({ popupMenu: vi.fn() }));
vi.mock('@/accounts.js', () => ({}));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));
vi.mock('@/utility/drive.js', () => ({}));
vi.mock('@/utility/achievements.js', () => ({ claimAchievement: vi.fn() }));
vi.mock('@/utility/mfm-function-picker.js', () => ({}));
vi.mock('@/utility/tour.js', () => ({}));
vi.mock('@/tips.js', () => ({}));
vi.mock('@/utility/autocomplete.js', () => ({ Autocomplete: class { detach() {} } }));
vi.mock('@/composables/use-uploader.js', async () => {
	const { ref } = await import('vue');
	return { useUploader: () => ({
		items: ref([]), uploading: ref(false), readyForUpload: ref(true), allItemsUploaded: ref(true),
		events: { on: vi.fn() }, reset: vi.fn(), dispose: vi.fn(),
	}) };
});
vi.mock('@/components/MkUploaderItems.vue', () => ({ default: {} }));
vi.mock('@/components/MkNotePreview.vue', () => ({ default: {} }));
vi.mock('@/components/MkPostFormAttaches.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkPollEditor.vue', () => ({ default: {} }));
vi.mock('@/components/MkNoteSimple.vue', () => ({ default: {} }));
vi.mock('@/components/MkRippleEffect.vue', () => ({ default: {} }));

describe('appendHashtagsToText', () => {
	test.each([
		{ description: 'ハッシュタグ欄が無効', text: 'body', hashtags: 'tag1', enabled: false, expected: 'body' },
		{ description: 'ハッシュタグ欄が空白だけ', text: 'body', hashtags: '   ', enabled: true, expected: 'body' },
		{ description: 'ハッシュタグ欄が null', text: 'body', hashtags: null, enabled: true, expected: 'body' },
		{ description: '本文が空', text: '', hashtags: 'tag1', enabled: true, expected: '#tag1' },
		{ description: '本文の最終行の後ろに空白を挟む', text: 'line1\nline2', hashtags: 'tag1', enabled: true, expected: 'line1\nline2 #tag1' },
		{ description: '最終行が空行ならそのまま続ける', text: 'body\n', hashtags: 'tag1', enabled: true, expected: 'body\n#tag1' },
		{ description: '既に # が付いたタグはそのまま', text: 'body', hashtags: '#tag1 tag2', enabled: true, expected: 'body #tag1 #tag2' },
		{ description: '連続した空白で余分な # を作らない', text: 'body', hashtags: ' tag1   tag2\ttag3 ', enabled: true, expected: 'body #tag1 #tag2 #tag3' },
	])('$description', ({ text, hashtags, enabled, expected }) => {
		expect(appendHashtagsToText(text, hashtags, enabled)).toBe(expected);
	});
});

function renderPostForm(props: { initialHashtags?: string } = {}) {
	const view = render(defineComponent({
		setup: () => () => h(MkPostForm, { ...props, autofocus: false, freezeAfterPosted: true }),
	}), {
		global: {
			stubs: { MkAvatar: true, MkEllipsis: true, Mfm: true, MkAcct: true, MkTime: true, I18n: true, MkTip: true },
			directives: { tooltip: {}, 'click-anime': {} },
		},
	});
	const textarea = view.getByTestId<HTMLTextAreaElement>('post-form-text');
	const submit = view.getByTestId<HTMLButtonElement>('post-form-submit');
	const hashtagsInput = view.getByPlaceholderText<HTMLInputElement>(i18n.ts.hashtags);
	const hashtagsToggle = view.container.querySelector<HTMLButtonElement>('button:has(.ti-hash)');
	if (!hashtagsToggle) throw new Error('Hashtags button not found');
	return { view, textarea, submit, hashtagsInput, hashtagsToggle };
}

afterEach(() => {
	cleanup();
	vi.mocked(misskeyApi).mockReset();
	hashtagSettings.postFormWithHashtags = false;
	hashtagSettings.postFormHashtags = '';
	miLocalStorage.removeItem('postFormState:["me",null,null,null]');
	miLocalStorage.removeItem('hashtags');
});

test('上限ちょうどの本文にハッシュタグを付けると、結合後の超過分を表示して投稿できなくする', async () => {
	const form = renderPostForm();
	await fireEvent.update(form.textarea, 'x'.repeat(3000));
	expect(form.submit.disabled).toBe(false);

	await fireEvent.click(form.hashtagsToggle);
	await fireEvent.update(form.hashtagsInput, 'tag1');
	expect(form.submit.disabled).toBe(true);
	expect(form.view.getByText('-6')).toBeTruthy();

	// ハッシュタグ欄を閉じれば結合されないので投稿できる
	await fireEvent.click(form.hashtagsToggle);
	expect(form.submit.disabled).toBe(false);
	expect(form.view.queryByText('-6')).toBeNull();
});

test('結合後の本文が上限ちょうどなら投稿でき、数えた本文をそのまま送信する', async () => {
	vi.mocked(misskeyApi).mockResolvedValue(undefined);
	hashtagSettings.postFormWithHashtags = true;
	hashtagSettings.postFormHashtags = 'tag1';
	const form = renderPostForm();
	await fireEvent.update(form.textarea, 'x'.repeat(2994));
	expect(form.submit.disabled).toBe(false);
	expect(form.view.getByText('0')).toBeTruthy();

	await fireEvent.click(form.submit);
	const expected = `${'x'.repeat(2994)} #tag1`;
	expect(expected).toHaveLength(3000);
	expect(misskeyApi).toHaveBeenCalledExactlyOnceWith('notes/create', expect.objectContaining({ text: expected }), undefined);
});

test('本文が改行で終わるときは空白を挟まずに数える', async () => {
	hashtagSettings.postFormWithHashtags = true;
	hashtagSettings.postFormHashtags = 'tag1';
	const form = renderPostForm();
	await fireEvent.update(form.textarea, `${'x'.repeat(2994)}\n`);
	expect(form.submit.disabled).toBe(false);

	await fireEvent.update(form.textarea, `${'x'.repeat(2995)}\n`);
	expect(form.submit.disabled).toBe(true);
});

test('ハッシュタグ欄の変換中の文字も数える', async () => {
	hashtagSettings.postFormWithHashtags = true;
	const form = renderPostForm();
	await fireEvent.update(form.textarea, 'x'.repeat(2996));
	expect(form.submit.disabled).toBe(false);

	await fireEvent.compositionUpdate(form.hashtagsInput, { data: 'tag1' });
	expect(form.submit.disabled).toBe(true);

	await fireEvent.compositionEnd(form.hashtagsInput, { data: 'tag1' });
	expect(form.submit.disabled).toBe(false);
});

test('連続した空白を含むハッシュタグでも、数えた本文と送信する本文が一致する', async () => {
	vi.mocked(misskeyApi).mockResolvedValue(undefined);
	hashtagSettings.postFormWithHashtags = true;
	hashtagSettings.postFormHashtags = 'tag1   tag2';
	const form = renderPostForm();
	const body = 'x'.repeat(2988);
	await fireEvent.update(form.textarea, body);
	// 'body #tag1 #tag2' は 2988 + 12 = 3000 文字
	expect(form.submit.disabled).toBe(false);

	await fireEvent.click(form.submit);
	expect(misskeyApi).toHaveBeenCalledExactlyOnceWith('notes/create', expect.objectContaining({ text: `${body} #tag1 #tag2` }), undefined);
});

test('タグページから開いても、本文が空のままでは投稿できない', async () => {
	const form = renderPostForm({ initialHashtags: 'requested-tag' });
	await waitFor(() => expect(form.hashtagsInput.value).toBe('requested-tag'));
	expect(form.submit.disabled).toBe(true);

	await fireEvent.update(form.textarea, 'body');
	expect(form.submit.disabled).toBe(false);
});
