/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { host } from '@@/js/config.js';
import type { PossiblyNonNormalizedPreferencesProfile } from '@/preferences/manager.js';
import { miLocalStorage } from '@/local-storage.js';

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/store.js', () => ({}));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.api }));
vi.mock('@/preferences/utility.js', () => ({ cloudBackup: vi.fn() }));
vi.mock('@@/js/interval.js', () => ({ createVisibilityAwareInterval: vi.fn() }));
vi.mock('broadcast-channel', () => ({
	BroadcastChannel: class {
		addEventListener() {}
		postMessage() {}
	},
}));

const user = { id: 'user-1' };
const accountScope = { server: host, account: user.id };

function loadPreferences(account: typeof user | null) {
	vi.resetModules();
	if (account == null) miLocalStorage.removeItem('account');
	else miLocalStorage.setItem('account', JSON.stringify({ ...account, token: 'token-1' }));
	return vi.importActual<typeof import('@/preferences.js')>('@/preferences.js');
}

function saveProfile(preferences: PossiblyNonNormalizedPreferencesProfile['preferences']) {
	miLocalStorage.setItem('preferences', JSON.stringify({
		id: 'profile-1',
		version: '1.0.0',
		type: 'main',
		modifiedAt: 1,
		name: 'テスト設定',
		preferences,
	} satisfies PossiblyNonNormalizedPreferencesProfile));
}

function syncRequest(key: string) {
	return { scope: ['client', 'preferences', 'sync'], key: 'default:' + key };
}

beforeEach(() => {
	mocks.api.mockReset();
	window.localStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
	window.localStorage.clear();
});

test('ログアウト中は同期せず、同じ端末での再ログイン時に保存済みスコープを同期する', async () => {
	saveProfile({
		hideMutedNotes: [[{}, true, { sync: true }]],
		uploadFolder: [[{}, null, {}], [accountScope, 'folder-1', { sync: true }]],
	});

	const guest = (await loadPreferences(null)).prefer;
	await guest.cloudReady;
	expect(guest.s.hideMutedNotes).toBe(true);
	expect(guest.s.uploadFolder).toBeNull();
	guest.commit('hideMutedNotes', false);
	expect(mocks.api).not.toHaveBeenCalled();
	expect(guest.isSyncEnabled('hideMutedNotes')).toBe(true);

	const cloudReads = Promise.withResolvers<void>();
	mocks.api.mockImplementation(async (_, request) => {
		await cloudReads.promise;
		return request.key === 'default:hideMutedNotes' ? [[{}, true]] : [[accountScope, 'folder-2']];
	});
	const signedIn = (await loadPreferences(user)).prefer;
	expect(signedIn.s.hideMutedNotes).toBe(false);
	expect(signedIn.s.uploadFolder).toBe('folder-1');
	cloudReads.resolve();
	await signedIn.cloudReady;

	expect(signedIn.s.hideMutedNotes).toBe(true);
	expect(signedIn.s.uploadFolder).toBe('folder-2');
	expect(mocks.api).toHaveBeenCalledTimes(2);
	expect(mocks.api).toHaveBeenCalledWith('i/registry/get', syncRequest('hideMutedNotes'));
	expect(mocks.api).toHaveBeenCalledWith('i/registry/get', syncRequest('uploadFolder'));
	expect(miLocalStorage.getItem('preferences')).toContain('folder-2');
});

test('取得に失敗した設定の保存値を保持し、他の設定の空値は同期する', async () => {
	saveProfile({
		hideMutedNotes: [[{}, true, { sync: true }]],
		uploadFolder: [[{}, null, {}], [accountScope, 'folder-1', { sync: true }]],
	});
	const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
	mocks.api.mockImplementation((_, request) => request.key === 'default:hideMutedNotes'
		? Promise.reject(new Error('test'))
		: Promise.resolve([[accountScope, null]]));

	const { prefer } = await loadPreferences(user);
	await expect(prefer.cloudReady).resolves.toBeUndefined();
	expect(prefer.s.hideMutedNotes).toBe(true);
	expect(prefer.s.uploadFolder).toBeNull();
	expect(prefer.isSyncEnabled('hideMutedNotes')).toBe(true);
	expect(warning).toHaveBeenCalledWith('Failed to fetch synced preference:', 'hideMutedNotes');
	expect(mocks.api).toHaveBeenCalledTimes(2);
});

test('同期を設定していない初回ログインで既定値をクラウドへ送信しない', async () => {
	const { prefer } = await loadPreferences(user);
	await prefer.cloudReady;
	expect(prefer.s.uploadFolder).toBeNull();
	expect(prefer.isSyncEnabled('uploadFolder')).toBe(false);
	expect(mocks.api).not.toHaveBeenCalled();
});

test('起動時の応答待ちに編集した設定を古いクラウド値に戻さない', async () => {
	saveProfile({ uploadFolder: [[{}, null, {}], [accountScope, 'folder-1', { sync: true }]] });
	const initialRead = Promise.withResolvers<unknown>();
	mocks.api.mockReturnValueOnce(initialRead.promise)
		.mockResolvedValueOnce([[accountScope, 'folder-2']])
		.mockResolvedValueOnce(undefined);

	const { prefer } = await loadPreferences(user);
	prefer.commit('uploadFolder', 'folder-3');
	initialRead.resolve([[accountScope, 'folder-2']]);
	await prefer.cloudReady;

	expect(prefer.s.uploadFolder).toBe('folder-3');
	expect(prefer.r.uploadFolder.value).toBe('folder-3');
	expect(miLocalStorage.getItem('preferences')).toContain('folder-3');
	expect(mocks.api).toHaveBeenCalledWith('i/registry/set', {
		...syncRequest('uploadFolder'),
		value: [[accountScope, 'folder-3']],
	});
});

test('応答待ちに同期を解除した設定を更新しない', async () => {
	saveProfile({ uploadFolder: [[{}, null, {}], [accountScope, 'folder-1', { sync: true }]] });
	const initialRead = Promise.withResolvers<unknown>();
	mocks.api.mockReturnValueOnce(initialRead.promise);

	const { prefer } = await loadPreferences(user);
	prefer.disableSync('uploadFolder');
	initialRead.resolve([[accountScope, 'folder-2']]);
	await prefer.cloudReady;

	expect(prefer.s.uploadFolder).toBe('folder-1');
	expect(prefer.isSyncEnabled('uploadFolder')).toBe(false);
	expect(mocks.api).toHaveBeenCalledTimes(1);
});

test('別タブからプロファイルを読み直した後に古い同期応答を保存しない', async () => {
	saveProfile({ uploadFolder: [[{}, null, {}], [accountScope, 'folder-1', { sync: true }]] });
	const initialRead = Promise.withResolvers<unknown>();
	mocks.api.mockReturnValueOnce(initialRead.promise).mockResolvedValueOnce([[accountScope, 'folder-3']]);

	const { prefer } = await loadPreferences(user);
	saveProfile({ uploadFolder: [[{}, null, {}], [accountScope, 'folder-3', { sync: true }]] });
	prefer.reloadProfile();
	initialRead.resolve([[accountScope, 'folder-2']]);
	await prefer.cloudReady;

	expect(prefer.s.uploadFolder).toBe('folder-3');
	expect(miLocalStorage.getItem('preferences')).toContain('folder-3');
});
