/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { defineComponent, h, nextTick, ref } from 'vue';
import type { DriveFile, Note } from 'misskey-js/entities.js';
import type { PostFormProps } from '@/types/post-form.js';
import MkPostForm from '@/components/MkPostForm.vue';
import { i18n } from '@/i18n.js';
import { miLocalStorage } from '@/local-storage.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const state = vi.hoisted(() => ({
	preferences: { rememberNoteVisibility: false, defaultNoteVisibility: 'home', defaultNoteLocalOnly: false, dimension: 0 },
	store: { visibility: 'followers', localOnly: false, showPreview: false, reactionAcceptance: null },
	user: { id: 'me', username: 'me', policies: { noteDraftLimit: 0, canScheduleNote: false } },
	allItemsUploaded: true,
	uploadItems: [] as { uploaded: DriveFile | null }[],
	upload: vi.fn<() => Promise<void>>(),
}));

vi.mock('@/preferences.js', () => ({ prefer: { s: state.preferences } }));
vi.mock('@/store.js', async () => {
	const { ref } = await import('vue');
	return { store: {
		s: state.store,
		r: { tl: ref(null), tips: ref({ postForm: true }) },
		model: (key: string) => ref(key === 'postFormWithHashtags' ? false : ''),
	} };
});
vi.mock('@/i.js', () => ({ ensureSignin: () => state.user, $i: state.user, incNotesCount: vi.fn(), notesCount: 2 }));
vi.mock('@/instance.js', () => ({ instance: { maxNoteTextLength: 3000 } }));
vi.mock('@/plugin.js', () => ({ getPluginHandlers: () => [] }));
vi.mock('@/os.js', () => ({ confirm: vi.fn(), apiWithDialog: vi.fn(), popupMenu: vi.fn() }));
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
		items: ref(state.uploadItems),
		upload: state.upload,
		uploading: ref(false),
		readyForUpload: ref(true),
		allItemsUploaded: ref(state.allItemsUploaded),
		events: { on: vi.fn() },
		reset: vi.fn(),
		dispose: vi.fn(),
	}) };
});
vi.mock('@/components/MkUploaderItems.vue', () => ({ default: {} }));
vi.mock('@/components/MkNotePreview.vue', () => ({ default: {} }));
vi.mock('@/components/MkPostFormAttaches.vue', () => ({ default: {} }));
vi.mock('@/components/MkPollEditor.vue', () => ({ default: {} }));
vi.mock('@/components/MkNoteSimple.vue', () => ({ default: {} }));
vi.mock('@/components/MkRippleEffect.vue', () => ({ default: {} }));

const channel = {
	id: 'channel-1',
	name: 'テストチャンネル',
	color: '#000000',
	isSensitive: false,
	allowRenoteToExternal: true,
	userId: 'me',
} satisfies NonNullable<PostFormProps['channel']>;
const createdAt = '2026-12-01T00:00:00.000Z';
const file = {
	id: 'file',
	createdAt,
	name: 'photo.png',
	type: 'image/png',
	md5: '15eca7fba0480996e2245f5185bf39f2',
	size: 4096,
	isSensitive: false,
	blurhash: null,
	properties: {},
	url: 'https://example.com/photo.png',
	thumbnailUrl: null,
	comment: null,
	folderId: null,
	userId: 'me',
} satisfies DriveFile;
const note = {
	id: 'deleted-note',
	createdAt,
	userId: 'me',
	user: {
		id: 'me',
		name: null,
		username: 'me',
		host: null,
		avatarUrl: 'https://example.com/avatar.png',
		avatarBlurhash: null,
		avatarDecorations: [],
		emojis: {},
		onlineStatus: 'unknown',
	},
	text: '削除して編集する本文',
	cw: '注釈',
	files: [file],
	poll: {
		choices: [
			{ text: '選択肢A', votes: 1, isVoted: true },
			{ text: '選択肢B', votes: 0, isVoted: false },
		],
		multiple: true,
		expiresAt: '2027-01-01T00:00:00.000Z',
	},
	channel,
	visibility: 'public',
	localOnly: true,
	dimension: 2,
	reactionAcceptance: 'likeOnly',
	reactionEmojis: {},
	reactions: {},
	reactionCount: 0,
	renoteCount: 0,
	repliesCount: 0,
} satisfies Note;

const draftKey = 'postFormState:["me","channel-1",null,null]';
const directDraftKey = 'postFormState:["me",null,null,null]';
const expectedPoll = {
	choices: ['選択肢A', '選択肢B'],
	multiple: true,
	expiresAt: Date.parse(note.poll.expiresAt),
	expiredAfter: null,
};
const emptyFormState = {
	text: ' \n ',
	useCw: false,
	cw: '無効な注釈',
	files: [],
	visibleUsers: [],
	poll: null,
	scheduledAt: null,
	visibility: 'followers',
	localOnly: false,
	dimension: 0,
};
const existingDraft = JSON.stringify({
	...emptyFormState,
	text: '以前の本文',
	useCw: true,
	cw: '以前の注釈',
	poll: expectedPoll,
	withHashtags: true,
	hashtags: 'previous-tag',
	serverDraftId: 'previous-server-draft',
	postAccountId: 'other-account',
});

function renderPostForm(props: PostFormProps & { mock?: boolean; freezeAfterPosted?: boolean }) {
	const form = ref<InstanceType<typeof MkPostForm>>();
	const onPosted = vi.fn();
	const result = render(defineComponent({
		setup: () => () => h(MkPostForm, { ...props, ref: form, autofocus: false, onPosted }),
	}), {
		global: {
			stubs: { MkAvatar: true, MkEllipsis: true, Mfm: true, MkAcct: true, MkTime: true, I18n: true, MkTip: true, XPostFormAttaches: true, MkPollEditor: true },
			directives: { tooltip: {}, 'click-anime': {} },
		},
	});
	if (!form.value) throw new Error('MkPostForm did not mount');
	return { ...result, form: form.value, onPosted, textarea: result.getByTestId<HTMLTextAreaElement>('post-form-text') };
}

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.mocked(os.confirm).mockReset();
	vi.mocked(os.apiWithDialog).mockReset();
	vi.mocked(os.popupMenu).mockReset();
	vi.mocked(misskeyApi).mockReset();
	state.allItemsUploaded = true;
	state.uploadItems = [];
	state.upload.mockReset();
	miLocalStorage.removeItem(draftKey);
	miLocalStorage.removeItem(directDraftKey);
	miLocalStorage.removeItem('hashtags');
});

test.each([
	{ description: '書きかけなし', saved: null },
	{ description: '空の書きかけ', saved: JSON.stringify(emptyFormState) },
	{ description: '壊れた書きかけ', saved: '{' },
])('削除して編集をすぐ閉じても同じチャンネルで内容を復元し、投稿後に下書きを消去する（$description）', async ({ saved }) => {
	if (saved != null) miLocalStorage.setItem(draftKey, saved);
	const redraft = renderPostForm({ channel, initialNote: note });
	await nextTick();
	expect(miLocalStorage.getItem(draftKey)).toBe(saved);

	expect(await redraft.form.canClose()).toBe(true);
	expect(os.confirm).not.toHaveBeenCalled();
	redraft.unmount();

	expect(miLocalStorage.getItemAsJson(draftKey)).toMatchObject({
		text: note.text,
		useCw: true,
		cw: note.cw,
		files: note.files,
		poll: expectedPoll,
		targetChannel: channel,
		visibility: note.visibility,
		localOnly: note.localOnly,
		dimension: note.dimension,
		reactionAcceptance: note.reactionAcceptance,
	});

	const restored = renderPostForm({ channel, freezeAfterPosted: true });
	await waitFor(() => expect(restored.textarea.value).toBe(note.text));
	expect(restored.getByPlaceholderText<HTMLInputElement>(i18n.ts.annotation).value).toBe(note.cw);
	expect(restored.getByText(channel.name)).toBeTruthy();

	vi.mocked(misskeyApi).mockResolvedValueOnce(undefined);
	await fireEvent.click(restored.getByTestId('post-form-submit'));
	expect(misskeyApi).toHaveBeenCalledExactlyOnceWith('notes/create', expect.objectContaining({
		text: note.text,
		cw: note.cw,
		fileIds: [file.id],
		poll: expectedPoll,
		channelId: channel.id,
		visibility: note.visibility,
		localOnly: note.localOnly,
		dimension: note.dimension,
		reactionAcceptance: note.reactionAcceptance,
	}), undefined);
	expect(miLocalStorage.getItem(draftKey)).toBeNull();
});

test('削除して編集を開いて本文を変更し投稿しても、既存の書きかけを読み書きしない', async () => {
	miLocalStorage.setItem(draftKey, existingDraft);
	const read = vi.spyOn(miLocalStorage, 'getItem');
	const write = vi.spyOn(miLocalStorage, 'setItem');
	const remove = vi.spyOn(miLocalStorage, 'removeItem');

	const redraft = renderPostForm({ channel, initialNote: { ...note, cw: null, poll: null }, freezeAfterPosted: true });
	expect(redraft.textarea.value).toBe(note.text);
	expect(redraft.getByPlaceholderText<HTMLInputElement>(i18n.ts.annotation).value).toBe('');
	await fireEvent.update(redraft.textarea, '変更後の本文');

	vi.mocked(misskeyApi).mockResolvedValueOnce(undefined);
	await fireEvent.click(redraft.getByTestId('post-form-submit'));
	expect(misskeyApi).toHaveBeenCalledExactlyOnceWith('notes/create', expect.objectContaining({
		text: '変更後の本文',
		channelId: channel.id,
	}), undefined);
	await waitFor(() => expect(redraft.onPosted).toHaveBeenCalledOnce());
	expect(await redraft.form.canClose()).toBe(true);
	expect(os.confirm).not.toHaveBeenCalled();
	expect(read).not.toHaveBeenCalledWith(draftKey);
	expect(write).not.toHaveBeenCalledWith(draftKey, expect.anything());
	expect(remove).not.toHaveBeenCalledWith(draftKey);
	expect(miLocalStorage.getItem(draftKey)).toBe(existingDraft);
});

test('既存の書きかけがある場合は閉じる前に確認し、どちらを選んでも書きかけを保持する', async () => {
	miLocalStorage.setItem(draftKey, existingDraft);
	vi.mocked(os.confirm).mockResolvedValueOnce({ canceled: true }).mockResolvedValueOnce({ canceled: false });
	const redraft = renderPostForm({ channel, initialNote: note });
	await fireEvent.update(redraft.textarea, '変更後の本文');

	expect(await redraft.form.canClose()).toBe(false);
	expect(os.confirm).toHaveBeenCalledExactlyOnceWith({
		type: 'warning',
		text: i18n.ts._postForm.discardDeleteAndEditWithExistingDraftConfirm,
		okText: i18n.ts.yes,
		cancelText: i18n.ts.no,
	});
	expect(redraft.textarea.value).toBe('変更後の本文');
	expect(miLocalStorage.getItem(draftKey)).toBe(existingDraft);

	expect(await redraft.form.canClose()).toBe(true);
	expect(os.confirm).toHaveBeenCalledTimes(2);
	expect(miLocalStorage.getItem(draftKey)).toBe(existingDraft);
});

test.each([false, true])('サーバー下書きに保存した内容から編集がある場合だけ確認する（保存中に編集: %s）', async (editedWhileSaving) => {
	miLocalStorage.setItem(draftKey, existingDraft);
	const save = Promise.withResolvers<{ createdDraft: { id: string } }>();
	vi.mocked(os.apiWithDialog).mockReturnValueOnce(save.promise);
	vi.mocked(os.confirm).mockResolvedValueOnce({ canceled: true });
	const redraft = renderPostForm({ channel, initialNote: note });

	const settingsButton = redraft.container.querySelector<HTMLButtonElement>('button:has(.ti-dots)');
	if (!settingsButton) throw new Error('Post form settings button not found');
	await fireEvent.click(settingsButton);
	const saveItem = vi.mocked(os.popupMenu).mock.lastCall?.[0].find(item =>
		item != null && 'type' in item && item.type === 'button' && item.text === i18n.ts._drafts.saveToDraft,
	);
	if (!saveItem || !('action' in saveItem)) throw new Error('Server draft menu item not found');
	await saveItem.action(new MouseEvent('click'));
	expect(os.apiWithDialog).toHaveBeenCalledExactlyOnceWith('notes/drafts/create', expect.objectContaining({ text: note.text }));
	if (editedWhileSaving) await fireEvent.update(redraft.textarea, '保存中に変更した本文');
	save.resolve({ createdDraft: { id: 'new-server-draft' } });
	await save.promise;

	expect(await redraft.form.canClose()).toBe(!editedWhileSaving);
	expect(os.confirm).toHaveBeenCalledTimes(editedWhileSaving ? 1 : 0);
	expect(miLocalStorage.getItem(draftKey)).toBe(existingDraft);
});

test('添付ファイルのアップロードが失敗した場合はサーバーに下書きを保存しない', async () => {
	state.uploadItems = [{ uploaded: null }];
	state.upload.mockResolvedValue(undefined);
	vi.mocked(os.apiWithDialog).mockResolvedValueOnce({ createdDraft: { id: 'draft-1' } });
	const redraft = renderPostForm({ channel, initialNote: note });
	const settingsButton = redraft.container.querySelector<HTMLButtonElement>('button:has(.ti-dots)');
	if (!settingsButton) throw new Error('Post form settings button not found');
	await fireEvent.click(settingsButton);
	const saveItem = vi.mocked(os.popupMenu).mock.lastCall?.[0].find(item =>
		item != null && 'type' in item && item.type === 'button' && item.text === i18n.ts._drafts.saveToDraft,
	);
	if (!saveItem || !('action' in saveItem)) throw new Error('Server draft menu item not found');

	await saveItem.action(new MouseEvent('click'));
	await nextTick();
	expect(state.upload).toHaveBeenCalledOnce();
	expect(os.apiWithDialog).not.toHaveBeenCalled();
	expect(redraft.textarea.value).toBe(note.text);
});

test('削除して編集を消去した場合は確認せずに閉じ、既存の書きかけを保持する', async () => {
	miLocalStorage.setItem(draftKey, existingDraft);
	const redraft = renderPostForm({ channel, initialNote: note });
	redraft.form.clear();
	await nextTick();
	expect(redraft.textarea.value).toBe('');
	expect(await redraft.form.canClose()).toBe(true);
	expect(os.confirm).not.toHaveBeenCalled();
	expect(miLocalStorage.getItem(draftKey)).toBe(existingDraft);
});

test('宛先の取得中に閉じても取得した宛先を書きかけに残す', async () => {
	const recipients = Promise.withResolvers<unknown>();
	vi.mocked(misskeyApi).mockReturnValueOnce(recipients.promise);
	const recipient = { ...note.user, id: 'recipient', username: 'recipient' };

	const redraft = renderPostForm({
		initialNote: { ...note, channel: null, visibility: 'specified', visibleUserIds: [recipient.id] },
	});
	const closeResults = Promise.all([redraft.form.canClose(), redraft.form.canClose()]);
	await nextTick();
	expect(miLocalStorage.getItem(directDraftKey)).toBeNull();
	expect(misskeyApi).toHaveBeenCalledExactlyOnceWith('users/show', { userIds: [recipient.id] });

	recipients.resolve([recipient]);
	expect(await closeResults).toEqual([true, true]);
	redraft.unmount();
	expect(miLocalStorage.getItemAsJson(directDraftKey)).toMatchObject({
		text: note.text,
		visibility: 'specified',
		visibleUsers: [recipient],
	});
	expect(os.confirm).not.toHaveBeenCalled();
});

test('モックの削除して編集ではローカルストレージを読み書きせず、確認も表示しない', async () => {
	state.allItemsUploaded = false;
	miLocalStorage.setItem(draftKey, existingDraft);
	const read = vi.spyOn(miLocalStorage, 'getItem');
	const write = vi.spyOn(miLocalStorage, 'setItem');
	const remove = vi.spyOn(miLocalStorage, 'removeItem');

	const redraft = renderPostForm({ channel, initialNote: note, mock: true });
	expect(redraft.textarea.value).toBe(note.text);
	await fireEvent.update(redraft.textarea, 'モックの本文');
	expect(await redraft.form.canClose()).toBe(true);
	redraft.form.clear();
	await nextTick();

	expect(read).not.toHaveBeenCalled();
	expect(write).not.toHaveBeenCalled();
	expect(remove).not.toHaveBeenCalled();
	expect(os.confirm).not.toHaveBeenCalled();
});
