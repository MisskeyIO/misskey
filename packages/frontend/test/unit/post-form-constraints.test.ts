/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h, nextTick, ref } from 'vue';
import type { Note } from 'misskey-js/entities.js';
import type { PostFormProps } from '@/types/post-form.js';
import type { MenuItem } from '@/types/menu.js';
import MkPostForm from '@/components/MkPostForm.vue';
import MkVisibilityPicker from '@/components/MkVisibilityPicker.vue';
import { i18n } from '@/i18n.js';
import * as os from '@/os.js';
import { store } from '@/store.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { clampVisibility, isAnyTargetLocalOnly, narrowestTargetVisibility } from '@/utility/post-form-constraints.js';

const state = vi.hoisted(() => ({
	user: { id: 'me', username: 'me', isSilenced: false, policies: { noteDraftLimit: 0, canScheduleNote: false } },
	instance: { maxNoteTextLength: 3000, dimensions: undefined as number | undefined },
	store: { visibility: 'public', localOnly: false, showPreview: false, reactionAcceptance: null },
}));

vi.mock('@/preferences.js', () => ({ prefer: { s: { rememberNoteVisibility: true, defaultNoteVisibility: 'public', defaultNoteLocalOnly: false, dimension: 0 } } }));
vi.mock('@/store.js', async () => {
	const { ref } = await import('vue');
	return { store: {
		s: state.store,
		r: { tl: ref(null), tips: ref({ postForm: true }) },
		model: (key: string) => ref(key === 'postFormWithHashtags' ? false : ''),
		set: vi.fn(),
	} };
});
vi.mock('@/i.js', () => ({ ensureSignin: () => state.user, $i: state.user, incNotesCount: vi.fn(), notesCount: 2 }));
// isDimensionEnabled は computed なので、テスト間で次元数を差し替えるには reactive が要る
vi.mock('@/instance.js', async () => {
	const { reactive } = await import('vue');
	state.instance = reactive(state.instance);
	return { instance: state.instance };
});
vi.mock('@/plugin.js', () => ({ getPluginHandlers: () => [] }));
vi.mock('@/os.js', () => ({ popupMenu: vi.fn(), popup: vi.fn(() => ({ dispose: vi.fn() })) }));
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
vi.mock('@/components/MkModal.vue', async () => {
	const { defineComponent, h } = await import('vue');
	return { default: defineComponent({
		setup(_, { slots, expose }) {
			expose({ close: () => {} });
			return () => h('div', slots.default?.({ type: 'popup' }));
		},
	}) };
});

describe('公開範囲と連合の制約', () => {
	test.each([
		{ targets: [], expected: 'public' },
		{ targets: [null, undefined], expected: 'public' },
		{ targets: [{ visibility: 'home' }], expected: 'home' },
		{ targets: [{ visibility: 'home' }, { visibility: 'followers' }], expected: 'followers' },
		{ targets: [{ visibility: 'specified' }, { visibility: 'home' }], expected: 'specified' },
	] as const)('返信先・引用元のうち最も狭い公開範囲: $expected', ({ targets, expected }) => {
		expect(narrowestTargetVisibility(targets)).toBe(expected);
	});

	test.each([
		{ visibility: 'public', min: 'home', expected: 'home' },
		{ visibility: 'home', min: 'followers', expected: 'followers' },
		{ visibility: 'followers', min: 'home', expected: 'followers' },
		{ visibility: 'specified', min: 'followers', expected: 'specified' },
		{ visibility: 'public', min: 'public', expected: 'public' },
	] as const)('$visibility を $min 以下に狭めると $expected', ({ visibility, min, expected }) => {
		expect(clampVisibility(visibility, min)).toBe(expected);
	});

	test('連合なしのノートが含まれるときだけ連合なしにする', () => {
		expect(isAnyTargetLocalOnly([null, { visibility: 'public', localOnly: false }])).toBe(false);
		expect(isAnyTargetLocalOnly([{ visibility: 'public' }, { visibility: 'public', localOnly: true }])).toBe(true);
	});
});

function makeNote(overrides: Partial<Note> = {}): Note {
	return {
		id: 'target-note',
		createdAt: '2026-12-01T00:00:00.000Z',
		userId: 'other',
		user: {
			id: 'other',
			name: null,
			username: 'other',
			host: null,
			avatarUrl: 'https://example.com/avatar.png',
			avatarBlurhash: null,
			avatarDecorations: [],
			emojis: {},
			onlineStatus: 'unknown',
		},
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

function renderPostForm(props: PostFormProps) {
	const form = ref<InstanceType<typeof MkPostForm>>();
	const view = render(defineComponent({
		setup: () => () => h(MkPostForm, { ...props, ref: form, autofocus: false }),
	}), {
		global: {
			stubs: { MkAvatar: true, MkEllipsis: true, Mfm: true, MkAcct: true, MkTime: true, I18n: true, MkTip: true },
			directives: { tooltip: {}, 'click-anime': {} },
		},
	});
	if (!form.value) throw new Error('MkPostForm did not mount');
	return { view, form: form.value };
}

function federationButton(view: ReturnType<typeof render>) {
	const button = view.container.querySelector<HTMLButtonElement>('button:has(.ti-rocket, .ti-rocket-off)');
	if (!button) throw new Error('Federation button not found');
	return button;
}

async function openVisibilityPicker(view: ReturnType<typeof render>, visibility: keyof typeof i18n.ts._visibility) {
	await fireEvent.click(view.getByRole('button', { name: i18n.ts._visibility[visibility] }));
	return vi.mocked(os.popup).mock.lastCall?.[1];
}

async function openOtherSettings(view: ReturnType<typeof render>) {
	const button = view.container.querySelector<HTMLButtonElement>('button:has(.ti-dots)');
	if (!button) throw new Error('Settings button not found');
	await fireEvent.click(button);
	return vi.mocked(os.popupMenu).mock.lastCall?.[0] ?? [];
}

function hasMenuItem(items: (MenuItem | null)[], icon: string) {
	return items.some(item => item != null && 'icon' in item && item.icon === icon);
}

afterEach(() => {
	cleanup();
	vi.mocked(os.popup).mockClear();
	vi.mocked(os.popupMenu).mockReset();
	vi.mocked(store.set).mockClear();
	vi.mocked(misskeyApi).mockReset();
	state.store.visibility = 'public';
	state.store.localOnly = false;
	state.instance.dimensions = undefined;
});

test.each(['reply', 'renote'] as const)('連合なしのノートへの%sは連合なしで始め、切り替えられない', async (kind) => {
	const { view } = renderPostForm({ [kind]: makeNote({ localOnly: true }) });
	await nextTick();

	const button = federationButton(view);
	expect(button.querySelector('.ti-rocket-off')).not.toBeNull();
	expect(button.disabled).toBe(true);
	expect(store.set).not.toHaveBeenCalled();
});

test('連合ありのノートへの返信では既定の連合設定を使う', async () => {
	const { view } = renderPostForm({ reply: makeNote() });
	await nextTick();

	const button = federationButton(view);
	expect(button.querySelector('.ti-rocket')).not.toBeNull();
	expect(button.disabled).toBe(false);
});

test.each([
	{ kind: 'renote', target: 'home', userId: 'other', defaultVisibility: 'public', expected: 'home' },
	{ kind: 'renote', target: 'home', userId: 'other', defaultVisibility: 'followers', expected: 'followers' },
	{ kind: 'renote', target: 'followers', userId: 'me', defaultVisibility: 'public', expected: 'followers' },
	{ kind: 'renote', target: 'followers', userId: 'me', defaultVisibility: 'home', expected: 'followers' },
	{ kind: 'reply', target: 'home', userId: 'other', defaultVisibility: 'public', expected: 'home' },
	{ kind: 'reply', target: 'home', userId: 'other', defaultVisibility: 'specified', expected: 'specified' },
	{ kind: 'reply', target: 'followers', userId: 'other', defaultVisibility: 'home', expected: 'followers' },
] as const)('$target のノートへの$kindは、既定が $defaultVisibility でも $expected で始め、それより広い公開範囲を選ばせない', async ({ kind, target, userId, defaultVisibility, expected }) => {
	vi.mocked(misskeyApi).mockResolvedValue([]);
	state.store.visibility = defaultVisibility;
	const { view } = renderPostForm({ [kind]: makeNote({ visibility: target, userId }) });
	await nextTick();

	const props = await openVisibilityPicker(view, expected);
	expect(props).toMatchObject({ currentVisibility: expected, minVisibility: target });
	expect(store.set).not.toHaveBeenCalled();
});

test('指名ノートへの返信は指名で始め、返信先の宛先を引き継ぐ', async () => {
	const recipient = makeNote().user;
	vi.mocked(misskeyApi).mockImplementation(async (endpoint, data) => {
		if (endpoint === 'users/show' && data != null && 'userId' in data) return recipient;
		return [];
	});
	const { view } = renderPostForm({ reply: makeNote({ visibility: 'specified', visibleUserIds: ['me'] }) });
	await nextTick();

	const props = await openVisibilityPicker(view, 'specified');
	expect(props).toMatchObject({ currentVisibility: 'specified', minVisibility: 'specified' });
	expect(misskeyApi).toHaveBeenCalledWith('users/show', { userId: 'other' });
});

test('消去しても返信先・引用元の制約を保つ', async () => {
	const { view, form } = renderPostForm({ renote: makeNote({ visibility: 'followers', userId: 'me', localOnly: true }) });
	await nextTick();

	form.clear();
	await nextTick();
	expect(view.getByRole('button', { name: i18n.ts._visibility.followers })).toBeTruthy();
	expect(federationButton(view).querySelector('.ti-rocket-off')).not.toBeNull();
	expect(federationButton(view).disabled).toBe(true);
});

describe('公開範囲の選択肢', () => {
	function renderPicker(props: { minVisibility?: 'public' | 'home' | 'followers' | 'specified'; isSilenced?: boolean }) {
		const view = render(MkVisibilityPicker, {
			props: { currentVisibility: 'public', isSilenced: props.isSilenced ?? false, minVisibility: props.minVisibility },
		});
		const button = (visibility: 'public' | 'home' | 'followers' | 'specified') => {
			const el = view.getByText(i18n.ts._visibility[visibility]).closest('button');
			if (!el) throw new Error(`${visibility} button not found`);
			return el;
		};
		return { button };
	}

	test.each([
		{ minVisibility: undefined, disabled: [] },
		{ minVisibility: 'home', disabled: ['public'] },
		{ minVisibility: 'followers', disabled: ['public', 'home'] },
		{ minVisibility: 'specified', disabled: ['public', 'home', 'followers'] },
	] as const)('$minVisibility より広い公開範囲だけを無効にする', ({ minVisibility, disabled }) => {
		const picker = renderPicker({ minVisibility });
		for (const visibility of ['public', 'home', 'followers', 'specified'] as const) {
			expect(picker.button(visibility).disabled).toBe((disabled as readonly string[]).includes(visibility));
		}
	});

	test('サイレンスされたユーザーは公開を選べない', () => {
		const picker = renderPicker({ isSilenced: true });
		expect(picker.button('public').disabled).toBe(true);
		expect(picker.button('home').disabled).toBe(false);
	});
});

describe('次元', () => {
	test.each([
		{ dimensions: undefined, shown: true },
		{ dimensions: 1, shown: false },
		{ dimensions: 2, shown: true },
	])('サーバーの次元数が $dimensions なら、その他の設定に次元の選択を表示する: $shown', async ({ dimensions, shown }) => {
		state.instance.dimensions = dimensions;
		const { view } = renderPostForm({});
		expect(hasMenuItem(await openOtherSettings(view), 'ti ti-cube')).toBe(shown);
		// ほかの項目は次元数に関係なく表示する
		expect(hasMenuItem(await openOtherSettings(view), 'ti ti-language')).toBe(true);
	});

	test.each([
		{ dimensions: undefined, private: true },
		{ dimensions: 1, private: false },
		{ dimensions: 10000, private: true },
	])('次元数が $dimensions のサーバーでは非公開次元を連合なしに固定する: $private', async ({ dimensions, private: isPrivate }) => {
		state.instance.dimensions = dimensions;
		const { view } = renderPostForm({ initialDimension: 1000 });
		await nextTick();

		const button = federationButton(view);
		expect(button.disabled).toBe(isPrivate);
		expect(button.querySelector('.ti-rocket-off') != null).toBe(isPrivate);
	});
});
