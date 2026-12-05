/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	post: vi.fn(),
	inputNumber: vi.fn(),
	alert: vi.fn(),
}));

vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: mocks.post, misskeyApiGet: vi.fn() }));
vi.mock('@/i18n.js', () => ({ updateI18n: vi.fn(), i18n: { ts: { dimension: 'Dimension', somethingHappened: 'An error occurred', tryAgain: 'Try again' } } }));
vi.mock('@/preferences.js', () => ({ prefer: { r: { dimension: { value: 0 } } } }));
vi.mock('@/os.js', () => ({ inputNumber: mocks.inputNumber, alert: mocks.alert }));

beforeEach(() => {
	mocks.post.mockReset();
	mocks.inputNumber.mockReset();
	mocks.alert.mockReset();
	vi.resetModules();
});

afterEach(() => {
	window.localStorage.clear();
});

test('キャッシュに次元数がない場合はサーバー情報を更新してから入力を受け付ける', async () => {
	window.localStorage.setItem('instance', JSON.stringify({ version: 'test' }));
	window.localStorage.setItem('instanceCachedAt', Date.now().toString());
	mocks.post.mockResolvedValue({ dimensions: 2 });
	mocks.inputNumber.mockResolvedValue({ canceled: false, result: 1 });

	const { selectDimension } = await import('@/utility/dimension.js');
	await expect(selectDimension(0)).resolves.toBe(1);
	expect(mocks.post).toHaveBeenCalledWith('meta', { detail: true }, undefined, undefined);
	expect(mocks.inputNumber).toHaveBeenCalledWith(expect.objectContaining({ min: 0, max: 1, step: 1 }));
});

test('設定済みの次元数が1の場合は0だけを選択できる', async () => {
	window.localStorage.setItem('instance', JSON.stringify({ dimensions: 1 }));
	mocks.inputNumber.mockResolvedValue({ canceled: false, result: 0 });

	const { selectDimension } = await import('@/utility/dimension.js');
	await expect(selectDimension(0)).resolves.toBe(0);
	expect(mocks.post).not.toHaveBeenCalled();
	expect(mocks.inputNumber).toHaveBeenCalledWith(expect.objectContaining({ min: 0, max: 0, step: 1 }));
});

test('サーバー情報の取得に失敗した場合は入力を開かずエラーを表示する', async () => {
	mocks.post.mockRejectedValue(new Error('test'));

	const { selectDimension } = await import('@/utility/dimension.js');
	await expect(selectDimension(0)).resolves.toBeUndefined();
	expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
	expect(mocks.inputNumber).not.toHaveBeenCalled();
});
