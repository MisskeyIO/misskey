/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { clearCache } from '@/utility/clear-cache.js';
import { miLocalStorage } from '@/local-storage.js';

const mocks = vi.hoisted(() => ({
	done: vi.fn(),
	alert: vi.fn(),
	reload: vi.fn(),
	api: vi.fn(),
	delMany: vi.fn(),
	fetchInstance: vi.fn(),
	fetchEmojis: vi.fn(),
}));

vi.mock('@/os.js', () => ({ waiting: () => mocks.done, alert: mocks.alert }));
vi.mock('@/utility/unison-reload.js', () => ({ unisonReload: mocks.reload }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApiGet: mocks.api }));
vi.mock('@/utility/idb-proxy.js', () => ({ delMany: mocks.delMany }));
vi.mock('@/instance.js', () => ({ instance: {}, fetchInstance: mocks.fetchInstance }));
vi.mock('@/custom-emojis.js', () => ({ fetchCustomEmojis: mocks.fetchEmojis }));
vi.mock('@/theme.js', () => ({
	clearAppliedThemeCache: () => {
		for (const key of ['theme', 'themeId', 'themeCachedVersion']) window.localStorage.removeItem(key);
	},
}));

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetAllMocks();
	window.localStorage.clear();
	mocks.api.mockResolvedValue(undefined);
	mocks.delMany.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	window.localStorage.clear();
});

test('キャッシュだけを削除し、絵文字を再取得せずに再読込する', async () => {
	const cached = ['instance', 'instanceCachedAt', 'emojis', 'lastEmojisFetchedAt', 'theme', 'themeId', 'themeCachedVersion'] as const;
	const retained = ['account', 'drafts', 'preferences', 'gaConsent', 'sensitiveContentConsent'] as const;
	for (const key of [...cached, ...retained]) miLocalStorage.setItem(key, '検査用');
	await clearCache();
	for (const key of cached) expect(miLocalStorage.getItem(key)).toBeNull();
	for (const key of retained) expect(miLocalStorage.getItem(key)).toBe('検査用');
	expect(mocks.delMany).toHaveBeenCalledExactlyOnceWith(['emojis', 'lastEmojisFetchedAt'], expect.any(AbortSignal));
	expect(mocks.api).toHaveBeenCalledExactlyOnceWith('clear-browser-cache', {}, 'misskey', expect.any(AbortSignal));
	expect(mocks.fetchInstance).toHaveBeenCalledExactlyOnceWith(true, expect.any(AbortSignal));
	expect(mocks.fetchEmojis).not.toHaveBeenCalled();
	expect(mocks.reload).toHaveBeenCalledOnce();
	expect(mocks.done).toHaveBeenCalledOnce();
	expect(mocks.alert).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test('ブラウザキャッシュ消去の fetch が通信エラーで拒否されても、インスタンス情報を取得して再読込する', async () => {
	mocks.api.mockRejectedValueOnce(new TypeError('Failed to fetch'));

	await clearCache();

	expect(mocks.fetchInstance).toHaveBeenCalledExactlyOnceWith(true, mocks.api.mock.calls[0][3]);
	expect(mocks.done).toHaveBeenCalledOnce();
	expect(mocks.reload).toHaveBeenCalledOnce();
	expect(mocks.alert).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test('ブラウザキャッシュ消去の通信エラー後にインスタンス情報も取得できなければエラーを表示する', async () => {
	mocks.api.mockRejectedValueOnce(new TypeError('Failed to fetch'));
	mocks.fetchInstance.mockRejectedValueOnce(new TypeError('Failed to fetch'));

	await clearCache();

	expect(mocks.fetchInstance).toHaveBeenCalledOnce();
	expect(mocks.done).toHaveBeenCalledOnce();
	expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	expect(mocks.reload).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test.each([
	['api', { statusCode: 503, message: 'Service Unavailable' }],
	['api', new DOMException('検査用', 'AbortError')],
	['delMany', new TypeError('検査用')],
	['fetchInstance', new TypeError('Failed to fetch')],
] as const)('%sの失敗（%s）時は待機を閉じ、再試行できる', async (stage, error) => {
	mocks[stage].mockRejectedValueOnce(error);
	await expect(clearCache()).resolves.toBeUndefined();
	expect(mocks.done).toHaveBeenCalledOnce();
	expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	expect(mocks.reload).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
	await clearCache();
	expect(mocks.reload).toHaveBeenCalledOnce();
});

test.each(['api', 'delMany', 'fetchInstance'] as const)('%sが10秒以上かかっても中断せず、実際の完了を待つ', async (stage) => {
	const abort = vi.spyOn(AbortController.prototype, 'abort');
	let release!: () => void;
	mocks[stage].mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
	const clearing = clearCache();
	await vi.advanceTimersByTimeAsync(30_000);
	expect(mocks.done).not.toHaveBeenCalled();
	expect(mocks.alert).not.toHaveBeenCalled();
	expect(mocks.reload).not.toHaveBeenCalled();
	expect(abort).not.toHaveBeenCalled();
	release();
	await clearing;
	expect(mocks.done).toHaveBeenCalledOnce();
	expect(mocks.reload).toHaveBeenCalledOnce();
	expect(mocks.alert).not.toHaveBeenCalled();
	expect(abort).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test.each([
	['delMany', 'resolve'],
	['delMany', 'reject'],
	['api', 'resolve'],
	['api', 'reject'],
	['fetchInstance', 'resolve'],
	['fetchInstance', 'reject'],
] as const)('%sが止まったら待機を閉じ、遅れて%sしても再読込しない', async (stage, outcome) => {
	const stalled = Promise.withResolvers<void>();
	mocks[stage].mockReturnValueOnce(stalled.promise);
	const clearing = clearCache();

	await vi.advanceTimersByTimeAsync(60_000);
	expect(mocks.done).toHaveBeenCalledOnce();
	expect(mocks.delMany.mock.calls[0][1].aborted).toBe(true);
	await clearing;
	expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	expect(mocks.reload).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);

	await clearCache();
	expect(mocks.reload).toHaveBeenCalledOnce();

	if (outcome === 'reject') {
		stalled.reject(stage === 'api' ? new TypeError('Failed to fetch') : new DOMException('検査用', 'AbortError'));
	} else {
		stalled.resolve();
	}
	// 次のイベントループまで進める。未処理の拒否があれば Vitest が検出する。
	await vi.advanceTimersByTimeAsync(0);
	expect(mocks.alert).toHaveBeenCalledOnce();
	expect(mocks.api).toHaveBeenCalledTimes(stage === 'delMany' ? 1 : 2);
	expect(mocks.fetchInstance).toHaveBeenCalledTimes(stage === 'fetchInstance' ? 2 : 1);
	expect(mocks.reload).toHaveBeenCalledOnce();
});
