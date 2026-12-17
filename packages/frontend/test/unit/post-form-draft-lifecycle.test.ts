/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { defineComponent, h, ref } from 'vue';
import type { Note, NoteDraft, UserDetailed } from 'misskey-js/entities.js';
import type { PostFormProps } from '@/types/post-form.js';
import type { MenuItem } from '@/types/menu.js';
import MkPostForm from '@/components/MkPostForm.vue';
import { i18n } from '@/i18n.js';
import { miLocalStorage } from '@/local-storage.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';

const state = vi.hoisted(() => ({
	user: { id: 'me', username: 'me', policies: { noteDraftLimit: 10, canScheduleNote: false, scheduleNoteLimit: 0 } },
}));

vi.mock('@/preferences.js', () => ({ prefer: { s: { rememberNoteVisibility: false, defaultNoteVisibility: 'public', defaultNoteLocalOnly: false, dimension: 0 } } }));
vi.mock('@/store.js', async () => {
	const { ref } = await import('vue');
	return { store: {
		s: { visibility: 'public', localOnly: false, showPreview: false, reactionAcceptance: null },
		r: { tl: ref(null), tips: ref({ postForm: true }) },
		model: (key: string) => ref(key === 'postFormWithHashtags' ? false : ''),
	} };
});
vi.mock('@/i.js', () => ({ ensureSignin: () => state.user, $i: state.user, incNotesCount: vi.fn(), notesCount: 2 }));
vi.mock('@/instance.js', () => ({ instance: { maxNoteTextLength: 3000 } }));
vi.mock('@/plugin.js', () => ({ getPluginHandlers: () => [] }));
vi.mock('@/os.js', () => ({
	confirm: vi.fn(),
	alert: vi.fn(),
	apiWithDialog: vi.fn(),
	popupMenu: vi.fn(),
	popup: vi.fn(() => ({ dispose: vi.fn() })),
	// 実装と同じく、失敗時は onFailure に渡す
	promiseDialog: vi.fn(<T>(promise: Promise<T>, _onSuccess?: unknown, onFailure?: ((err: unknown) => void) | null) => {
		promise.catch((err: unknown) => onFailure?.(err));
		return promise;
	}),
	apiErrorHandler: vi.fn(),
}));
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
		items: ref([]),
		uploading: ref(false),
		readyForUpload: ref(true),
		allItemsUploaded: ref(true),
		events: { on: vi.fn() },
		reset: vi.fn(),
		abortAll: vi.fn(),
		removeItem: vi.fn(),
		dispose: vi.fn(),
	}) };
});
vi.mock('@/components/MkUploaderItems.vue', () => ({ default: {} }));
vi.mock('@/components/MkNotePreview.vue', () => ({ default: {} }));
vi.mock('@/components/MkPostFormAttaches.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/MkPollEditor.vue', () => ({ default: {} }));
vi.mock('@/components/MkNoteSimple.vue', () => ({ default: {} }));
vi.mock('@/components/MkRippleEffect.vue', () => ({ default: {} }));

const formStateKey = 'postFormState:["me",null,null,null]';
const noSuchDraftError = { id: '49cd6b9d-848e-41ee-b0b9-adaca711a6b1', code: 'NO_SUCH_NOTE_DRAFT', message: 'No such note draft.' };

function makeDraft(id: string, text: string): NoteDraft {
	return {
		id,
		createdAt: '2026-12-01T00:00:00.000Z',
		text,
		cw: null,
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
		replyId: null,
		renoteId: null,
		reply: null,
		renote: null,
		visibility: 'public',
		visibleUserIds: [],
		fileIds: [],
		files: [],
		hashtag: null,
		poll: null,
		channelId: null,
		channel: null,
		localOnly: false,
		dimension: 0,
		lang: null,
		reactionAcceptance: null,
		scheduledAt: null,
		isActuallyScheduled: false,
		scheduledFailureReason: null,
		noExtractMentions: false,
		noExtractHashtags: false,
		noExtractEmojis: false,
	};
}

function settle() {
	return new Promise(resolve => setTimeout(resolve, 0));
}

function findMenuButton(items: (MenuItem | null)[] | undefined, text: string) {
	const item = items?.find(x => x != null && 'text' in x && x.text === text);
	if (item == null || !('action' in item) || item.action == null) throw new Error(`Menu item not found: ${text}`);
	return item.action;
}

async function renderPostForm(props: PostFormProps = {}) {
	const onPosted = vi.fn();
	const form = ref<InstanceType<typeof MkPostForm>>();
	const view = render(defineComponent({
		setup: () => () => h(MkPostForm, { ...props, ref: form, autofocus: false, onPosted }),
	}), {
		global: {
			stubs: { MkAvatar: true, MkEllipsis: true, Mfm: true, MkAcct: true, MkTime: true, I18n: true, MkTip: true },
			directives: { tooltip: {}, 'click-anime': {} },
		},
	});
	// 書きかけの復元を待つ
	await settle();
	const textarea = view.getByTestId<HTMLTextAreaElement>('post-form-text');

	async function saveDraft() {
		const settingsButton = view.container.querySelector<HTMLButtonElement>('button:has(.ti-dots)');
		if (!settingsButton) throw new Error('Post form settings button not found');
		await fireEvent.click(settingsButton);
		await findMenuButton(vi.mocked(os.popupMenu).mock.lastCall?.[0], i18n.ts._drafts.saveToDraft)(new MouseEvent('click'));
	}

	async function openDraftsDialog() {
		const draftButton = view.container.querySelector<HTMLButtonElement>('button:has(.ti-pencil-minus)');
		if (!draftButton) throw new Error('Draft button not found');
		await fireEvent.click(draftButton);
		await findMenuButton(vi.mocked(os.popupMenu).mock.lastCall?.[0], i18n.ts._drafts.listDrafts)(new MouseEvent('click'));
		const events = vi.mocked(os.popup).mock.lastCall?.[2] as { restore: (draft: NoteDraft) => Promise<void>; deleted: (id: string) => void } | undefined;
		if (!events) throw new Error('Drafts dialog was not opened');
		return events;
	}

	async function restoreDraft(draft: NoteDraft) {
		const dialog = await openDraftsDialog();
		await dialog.restore(draft);
		await waitFor(() => expect(textarea.value).toBe(draft.text));
		return dialog;
	}

	async function post() {
		vi.mocked(misskeyApi).mockResolvedValueOnce(undefined);
		await fireEvent.click(view.getByTestId('post-form-submit'));
		await waitFor(() => expect(onPosted).toHaveBeenCalledOnce());
		await settle();
	}

	return { view, textarea, saveDraft, openDraftsDialog, restoreDraft, post };
}

function makeNote(overrides: Partial<Note> = {}): Note {
	return {
		id: 'target-note',
		createdAt: '2026-12-01T00:00:00.000Z',
		userId: 'author',
		user: { ...makeDraft('', '').user, id: 'author', username: 'author' },
		text: 'Target note',
		cw: null,
		visibility: 'public',
		localOnly: false,
		reactionAcceptance: null,
		reactionEmojis: {},
		reactions: {},
		reactionCount: 0,
		renoteCount: 0,
		repliesCount: 0,
		...overrides,
	};
}

function mockRecipients() {
	vi.mocked(misskeyApi).mockImplementation(async (_endpoint, data) => {
		const user = (id: string) => ({ ...makeDraft('', '').user, id, username: id }) as UserDetailed;
		const params = data as { userId?: string; userIds?: string[] } | undefined;
		if (params?.userIds) return params.userIds.map(user);
		if (params?.userId) return user(params.userId);
		return undefined;
	});
}

const specifiedReply = makeNote({ visibility: 'specified', visibleUserIds: ['me', 'friend'] });

function editingBanner(view: ReturnType<typeof render>) {
	return view.queryByTestId('post-form-editing-server-draft');
}

function endpointCalls(endpoint: string) {
	return vi.mocked(misskeyApi).mock.calls.filter(([name]) => name === endpoint);
}

afterEach(() => {
	cleanup();
	vi.mocked(os.confirm).mockReset();
	vi.mocked(os.apiWithDialog).mockReset();
	vi.mocked(os.popupMenu).mockReset();
	vi.mocked(os.popup).mockClear();
	vi.mocked(os.apiErrorHandler).mockReset();
	vi.mocked(misskeyApi).mockReset();
	miLocalStorage.removeItem(formStateKey);
	miLocalStorage.removeItem('postFormState:["me",null,"target-note",null]');
	miLocalStorage.removeItem('hashtags');
});

test('下書きへ保存するとフォームを消去し、続けて保存した下書きは別の下書きとして作成する', async () => {
	const form = await renderPostForm();
	vi.mocked(os.apiWithDialog)
		.mockResolvedValueOnce({ createdDraft: { id: 'draft-1' } })
		.mockResolvedValueOnce({ createdDraft: { id: 'draft-2' } });

	await fireEvent.update(form.textarea, 'Draft 1');
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));
	expect(editingBanner(form.view)).toBeNull();
	expect(miLocalStorage.getItem(formStateKey)).toBeNull();

	await fireEvent.update(form.textarea, 'Draft 2');
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));

	expect(vi.mocked(os.apiWithDialog).mock.calls).toEqual([
		['notes/drafts/create', expect.objectContaining({ text: 'Draft 1' })],
		['notes/drafts/create', expect.objectContaining({ text: 'Draft 2' })],
	]);
	expect(endpointCalls('notes/drafts/update')).toEqual([]);
});

test('下書きへ保存した後に別のノートを投稿しても、保存した下書きを削除しない', async () => {
	const form = await renderPostForm();
	vi.mocked(os.apiWithDialog).mockResolvedValueOnce({ createdDraft: { id: 'draft-1' } });

	await fireEvent.update(form.textarea, 'Draft 1');
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));

	await fireEvent.update(form.textarea, 'Normal post');
	await form.post();
	expect(endpointCalls('notes/create')).toEqual([['notes/create', expect.objectContaining({ text: 'Normal post' }), undefined]]);
	expect(endpointCalls('notes/drafts/delete')).toEqual([]);
});

test('保存中に書き足した内容は残し、保存した下書きとの紐付けだけを外す', async () => {
	const form = await renderPostForm();
	const saving = Promise.withResolvers<{ createdDraft: { id: string } }>();
	vi.mocked(os.apiWithDialog).mockReturnValueOnce(saving.promise).mockResolvedValueOnce({ createdDraft: { id: 'draft-2' } });

	await fireEvent.update(form.textarea, 'Draft 1');
	await form.saveDraft();
	await fireEvent.update(form.textarea, 'Draft 1 and more');
	saving.resolve({ createdDraft: { id: 'draft-1' } });
	await settle();

	expect(form.textarea.value).toBe('Draft 1 and more');
	expect(editingBanner(form.view)).toBeNull();

	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));
	expect(vi.mocked(os.apiWithDialog).mock.calls).toEqual([
		['notes/drafts/create', expect.objectContaining({ text: 'Draft 1' })],
		['notes/drafts/create', expect.objectContaining({ text: 'Draft 1 and more' })],
	]);
	expect(endpointCalls('notes/drafts/update')).toEqual([]);
});

test('一覧から復元した下書きは編集中と表示し、保存すると同じ下書きを更新してフォームを消去する', async () => {
	const form = await renderPostForm();
	await form.restoreDraft(makeDraft('draft-1', 'Draft 1'));
	expect(editingBanner(form.view)).not.toBeNull();

	vi.mocked(misskeyApi).mockResolvedValueOnce({ updatedDraft: { id: 'draft-1' } });
	await fireEvent.update(form.textarea, 'Draft 1 edited');
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));

	expect(endpointCalls('notes/drafts/update')).toEqual([
		['notes/drafts/update', expect.objectContaining({ draftId: 'draft-1', text: 'Draft 1 edited' })],
	]);
	expect(os.apiWithDialog).not.toHaveBeenCalled();
	expect(editingBanner(form.view)).toBeNull();
});

test('下書き一覧で編集中の下書きを削除すると紐付けを外し、次の保存では新しく作成する', async () => {
	const form = await renderPostForm();
	const dialog = await form.restoreDraft(makeDraft('draft-1', 'Draft 1'));

	dialog.deleted('draft-other');
	await settle();
	expect(editingBanner(form.view)).not.toBeNull();

	dialog.deleted('draft-1');
	await settle();
	expect(editingBanner(form.view)).toBeNull();
	expect(miLocalStorage.getItemAsJson(formStateKey)).toMatchObject({ text: 'Draft 1', serverDraftId: null });

	vi.mocked(os.apiWithDialog).mockResolvedValueOnce({ createdDraft: { id: 'draft-2' } });
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));
	expect(os.apiWithDialog).toHaveBeenCalledExactlyOnceWith('notes/drafts/create', expect.objectContaining({ text: 'Draft 1' }));
	expect(endpointCalls('notes/drafts/update')).toEqual([]);
});

test('更新しようとした下書きが別の場所で削除されていたら、エラーを出さずに新しい下書きとして保存する', async () => {
	const form = await renderPostForm();
	await form.restoreDraft(makeDraft('draft-1', 'Draft 1'));

	vi.mocked(misskeyApi)
		.mockRejectedValueOnce(noSuchDraftError)
		.mockResolvedValueOnce({ createdDraft: { id: 'draft-2' } });
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));

	expect(vi.mocked(misskeyApi).mock.calls).toEqual([
		['notes/drafts/update', expect.objectContaining({ draftId: 'draft-1', text: 'Draft 1' })],
		['notes/drafts/create', expect.not.objectContaining({ draftId: expect.anything() })],
	]);
	expect(vi.mocked(misskeyApi).mock.calls[1][1]).toMatchObject({ text: 'Draft 1' });
	expect(os.apiErrorHandler).not.toHaveBeenCalled();
	expect(editingBanner(form.view)).toBeNull();
});

test('下書きの更新がほかの理由で失敗したら、エラーを知らせて内容と紐付けを残す', async () => {
	const form = await renderPostForm();
	await form.restoreDraft(makeDraft('draft-1', 'Draft 1'));

	const rateLimited = { id: 'rate-limit-error', code: 'RATE_LIMIT_EXCEEDED', message: 'Rate limit exceeded.' };
	vi.mocked(misskeyApi).mockRejectedValueOnce(rateLimited);
	await form.saveDraft();
	await settle();

	expect(endpointCalls('notes/drafts/create')).toEqual([]);
	expect(os.apiErrorHandler).toHaveBeenCalledExactlyOnceWith(rateLimited, 'notes/drafts/update');
	expect(form.textarea.value).toBe('Draft 1');
	expect(editingBanner(form.view)).not.toBeNull();
});

test('復元した下書きをそのまま投稿するとその下書きを削除する', async () => {
	const form = await renderPostForm();
	await form.restoreDraft(makeDraft('draft-1', 'Draft 1'));

	await form.post();
	expect(endpointCalls('notes/drafts/delete')).toEqual([['notes/drafts/delete', { draftId: 'draft-1' }]]);
});

test('復元した下書きとの紐付けを外して投稿すると、下書きを削除しない', async () => {
	const form = await renderPostForm();
	await form.restoreDraft(makeDraft('draft-1', 'Draft 1'));

	await fireEvent.click(form.view.getByTestId('post-form-detach-server-draft'));
	expect(editingBanner(form.view)).toBeNull();
	expect(form.textarea.value).toBe('Draft 1');

	await fireEvent.update(form.textarea, 'Normal post');
	await form.post();
	expect(endpointCalls('notes/create')).toEqual([['notes/create', expect.objectContaining({ text: 'Normal post' }), undefined]]);
	expect(endpointCalls('notes/drafts/delete')).toEqual([]);
});

test('端末に保持された書きかけが下書きと紐付いていれば、開き直したときに編集中と表示する', async () => {
	miLocalStorage.setItem(formStateKey, JSON.stringify({
		text: 'Draft 1', useCw: false, cw: null, visibility: 'public', localOnly: false, files: [], poll: null, visibleUsers: [],
		dimension: 0, scheduledAt: null, withHashtags: false, hashtags: '', serverDraftId: 'draft-1', postAccountId: null,
	}));
	const form = await renderPostForm();
	await waitFor(() => expect(form.textarea.value).toBe('Draft 1'));
	expect(editingBanner(form.view)).not.toBeNull();
});

test('指名返信で下書きへ保存しても、返信先の宛先を保つ', async () => {
	mockRecipients();
	const form = await renderPostForm({ reply: specifiedReply });
	vi.mocked(os.apiWithDialog).mockResolvedValueOnce({ createdDraft: { id: 'draft-1' } });

	await fireEvent.update(form.textarea, 'Draft 1');
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));
	expect(os.apiWithDialog).toHaveBeenCalledWith('notes/drafts/create', expect.objectContaining({
		text: 'Draft 1', replyId: 'target-note', visibility: 'specified', visibleUserIds: ['friend', 'author'],
	}));

	await fireEvent.update(form.textarea, 'Next reply');
	await form.post();
	expect(endpointCalls('notes/create')).toEqual([['notes/create', expect.objectContaining({
		text: 'Next reply', replyId: 'target-note', visibility: 'specified', visibleUserIds: ['friend', 'author'],
	}), undefined]]);
});

test('指名返信で別の下書きを復元して保存すると、次の投稿は元の返信先と宛先に戻る', async () => {
	mockRecipients();
	const form = await renderPostForm({ reply: specifiedReply });
	await form.restoreDraft(makeDraft('draft-1', 'Draft 1'));
	vi.mocked(misskeyApi).mockResolvedValueOnce({ updatedDraft: { id: 'draft-1' } });
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));

	await fireEvent.update(form.textarea, 'Next reply');
	await form.post();
	expect(endpointCalls('notes/create')).toEqual([['notes/create', expect.objectContaining({
		replyId: 'target-note', visibility: 'specified', visibleUserIds: ['friend', 'author'],
	}), undefined]]);
});

const otherNote = makeNote({ id: 'other-note', visibility: 'followers' });

test.each([
	{ target: '返信先', overrides: { replyId: 'other-note', reply: otherNote } },
	{ target: '引用元', overrides: { renoteId: 'other-note', renote: otherNote } },
	{ target: 'チャンネル', overrides: { channelId: 'channel-1', channel: { id: 'channel-1', name: 'channel', color: '#000000', isSensitive: false, allowRenoteToExternal: true, userId: null } } },
])('$targetのある下書きを復元して保存した後の新しい投稿には、$targetを付けない', async ({ overrides }) => {
	const form = await renderPostForm();
	await form.restoreDraft({ ...makeDraft('draft-1', 'Draft 1'), visibility: 'followers', ...overrides });
	vi.mocked(misskeyApi).mockResolvedValueOnce({ updatedDraft: { id: 'draft-1' } });
	await form.saveDraft();
	await waitFor(() => expect(form.textarea.value).toBe(''));

	await fireEvent.update(form.textarea, 'Unrelated note');
	await form.post();
	const [, payload] = endpointCalls('notes/create')[0];
	expect(payload).toMatchObject({ text: 'Unrelated note', visibility: 'public' });
	expect(payload).toHaveProperty('replyId', undefined);
	expect(payload).toHaveProperty('renoteId', undefined);
	expect(payload).toHaveProperty('channelId', undefined);
});
