/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { miLocalStorage } from '@/local-storage.js';
import { signout } from '@/signout.js';

const mocks = vi.hoisted(() => ({
	backup: vi.fn(),
	getAccounts: vi.fn(),
	login: vi.fn(),
	removeAccount: vi.fn(),
	reload: vi.fn(),
}));

vi.mock('@/i.js', () => ({ $i: { id: 'user-1', token: 'token-1' } }));
vi.mock('@/os.js', () => ({ waiting: vi.fn() }));
vi.mock('@/store.js', () => ({ store: { s: { enablePreferencesAutoCloudBackup: true } } }));
vi.mock('@/preferences/utility.js', () => ({ cloudBackup: mocks.backup }));
vi.mock('@/utility/misskey-api.js', () => ({}));
vi.mock('@/utility/unison-reload.js', () => ({ unisonReload: mocks.reload }));
vi.mock('@/accounts.js', () => ({
	getAccounts: mocks.getAccounts,
	removeAccount: mocks.removeAccount,
	login: mocks.login,
}));

afterEach(() => {
	window.localStorage.clear();
	vi.resetAllMocks();
	vi.restoreAllMocks();
});

test.each([false, true])('バックアップ失敗後も設定を保持してログアウトする（別アカウント: %s）', async (hasAnotherAccount) => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	mocks.backup.mockRejectedValue(new Error('test'));
	mocks.getAccounts.mockResolvedValue(hasAnotherAccount ? [{ token: 'token-2' }] : []);
	miLocalStorage.setItem('account', JSON.stringify({ id: 'user-1', token: 'token-1' }));
	miLocalStorage.setItem('preferences', 'profile-1');

	await signout();

	expect(mocks.backup).toHaveBeenCalledOnce();
	expect(miLocalStorage.getItem('account')).toBeNull();
	expect(miLocalStorage.getItem('preferences')).toBe('profile-1');
	expect(mocks.removeAccount).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'user-1');
	if (hasAnotherAccount) {
		expect(mocks.login).toHaveBeenCalledExactlyOnceWith('token-2');
		expect(mocks.reload).not.toHaveBeenCalled();
	} else {
		expect(mocks.reload).toHaveBeenCalledExactlyOnceWith('/');
		expect(mocks.login).not.toHaveBeenCalled();
	}
});
