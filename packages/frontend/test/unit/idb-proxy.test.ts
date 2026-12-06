/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	useStore: vi.fn(),
}));

vi.mock('idb-keyval', async importOriginal => ({
	...await importOriginal<typeof import('idb-keyval')>(),
	createStore: () => mocks.useStore,
	set: vi.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
	vi.stubGlobal('indexedDB', { open: vi.fn() });
	mocks.useStore.mockReset();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

function createStore() {
	const transaction = {
		oncomplete: vi.fn(),
		onabort: vi.fn(),
		error: new DOMException('検査用', 'AbortError'),
		abort: vi.fn(() => transaction.onabort()),
	};
	return { transaction, delete: vi.fn() };
}

test('接続待機中に中断した場合は、接続が開いても削除しない', async () => {
	const { delMany } = await import('@/utility/idb-proxy.js');
	const connection = Promise.withResolvers<void>();
	const store = createStore();
	mocks.useStore.mockImplementation((_mode, callback) => connection.promise.then(() => callback(store)));
	const controller = new AbortController();
	const deleting = delMany(['emojis', 'lastEmojisFetchedAt'], controller.signal);

	controller.abort();
	connection.resolve();
	await expect(deleting).rejects.toMatchObject({ name: 'AbortError' });
	expect(store.delete).not.toHaveBeenCalled();
});

test('削除は1件のトランザクションにまとめ、待機中の中断を伝える', async () => {
	const { delMany } = await import('@/utility/idb-proxy.js');
	const store = createStore();
	mocks.useStore.mockImplementation((_mode, callback) => callback(store));
	const controller = new AbortController();
	const deleting = delMany(['emojis', 'lastEmojisFetchedAt'], controller.signal);

	expect(mocks.useStore).toHaveBeenCalledExactlyOnceWith('readwrite', expect.any(Function));
	expect(store.delete.mock.calls).toEqual([['emojis'], ['lastEmojisFetchedAt']]);
	controller.abort();
	await expect(deleting).rejects.toBe(store.transaction.error);
	expect(store.transaction.abort).toHaveBeenCalledOnce();
});
