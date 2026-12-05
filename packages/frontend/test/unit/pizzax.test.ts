/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Pizzax } from '@/lib/pizzax.js';

const mocks = vi.hoisted(() => ({ api: vi.fn(), get: vi.fn(), set: vi.fn() }));

vi.mock('@/i.js', () => ({ $i: { id: 'user-1' } }));
vi.mock('@/store.js', () => ({ store: { ready: Promise.resolve() } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.api }));
vi.mock('@/utility/idb-proxy.js', () => ({ get: mocks.get, set: mocks.set }));
vi.mock('broadcast-channel', () => ({
	BroadcastChannel: class {
		addEventListener() {}
	},
}));

const accountDefinition = {
	updated: { where: 'account', default: 'default' },
	missing: { where: 'account', default: 'default' },
	local: { where: 'deviceAccount', default: 'default' },
} as const;

beforeEach(() => {
	vi.resetAllMocks();
	mocks.get.mockImplementation(async (key) => {
		if (key === 'pizzax::test::cache::user-1') return { updated: 'cached', missing: 'cached' };
		if (key === 'pizzax::test::user-1') return { local: 'device' };
		return null;
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

test('アカウント状態の取得に失敗した場合はキャッシュを使用し、読込失敗を返す', async () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	mocks.api.mockRejectedValue(new Error('test'));
	const state = new Pizzax('test', accountDefinition);

	await expect(state.loaded).resolves.toBe(false);
	expect(state.s).toEqual({ updated: 'cached', missing: 'cached', local: 'device' });
	expect(mocks.set).not.toHaveBeenCalled();
});

test('取得に成功した場合はアカウント状態とキャッシュだけを更新する', async () => {
	mocks.api.mockResolvedValue({ updated: 'remote', local: 'ignored' });
	const state = new Pizzax('test', accountDefinition);

	await expect(state.loaded).resolves.toBe(true);
	expect(mocks.api).toHaveBeenCalledExactlyOnceWith('i/registry/get-all', { scope: ['client', 'test'] });
	expect(state.s).toEqual({ updated: 'remote', missing: 'default', local: 'device' });
	expect(mocks.set).toHaveBeenCalledExactlyOnceWith('pizzax::test::cache::user-1', { updated: 'remote' });
});

test('端末だけに保存するストアはアカウント状態を取得しない', async () => {
	const state = new Pizzax('test', { local: accountDefinition.local });

	await expect(state.loaded).resolves.toBe(true);
	expect(state.s.local).toBe('device');
	expect(mocks.api).not.toHaveBeenCalled();
	expect(mocks.set).not.toHaveBeenCalled();
});
