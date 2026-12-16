/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { unisonReload } from '@/utility/unison-reload.js';
import { misskeyApiGet } from '@/utility/misskey-api.js';
import * as os from '@/os.js';
import { miLocalStorage } from '@/local-storage.js';
import { fetchInstance } from '@/instance.js';
import { clearAppliedThemeCache } from '@/theme.js';
import { delMany } from '@/utility/idb-proxy.js';
import { i18n } from '@/i18n.js';

const CLEAR_CACHE_TIMEOUT_MS = 60_000;

export async function clearCache() {
	const done = os.waiting();
	const controller = new AbortController();
	const { signal } = controller;
	let timeout: number | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timeout = window.setTimeout(() => {
			const error = new DOMException('Cache clearing timed out', 'TimeoutError');
			controller.abort(error);
			reject(error);
		}, CLEAR_CACHE_TIMEOUT_MS);
	});

	try {
		miLocalStorage.removeItem('instance');
		miLocalStorage.removeItem('instanceCachedAt');
		miLocalStorage.removeItem('emojis');
		miLocalStorage.removeItem('lastEmojisFetchedAt');
		clearAppliedThemeCache();

		const clearing = (async () => {
			// ログイン情報や下書きと同じ保存領域なので、対象のキーだけを削除する。
			await delMany(['emojis', 'lastEmojisFetchedAt'], signal);
			signal.throwIfAborted();
			await misskeyApiGet('clear-browser-cache', {}, 'misskey', signal).catch((error: unknown) => {
				// ブラウザキャッシュ消去の通信だけが失敗しても、アプリ内キャッシュの更新は続ける。
				if (!(error instanceof TypeError)) throw error;
			});
			signal.throwIfAborted();
			await fetchInstance(true, signal);
		})();
		// Promise.race は時間切れ後に clearing が失敗した場合も拒否を処理する。
		await Promise.race([clearing, deadline]);
	} catch {
		return os.alert({ type: 'error', title: i18n.ts.clearCache, text: `${i18n.ts.somethingHappened}\n${i18n.ts.tryAgain}` });
	} finally {
		window.clearTimeout(timeout);
		done();
	}

	unisonReload();
}
