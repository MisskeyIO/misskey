/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// FirefoxのプライベートモードなどではindexedDBが使用不可能なので、
// indexedDBが使えない環境ではlocalStorageを使う
import {
	createStore,
	get as iget,
	set as iset,
	delMany as idelMany,
	clear as iclear,
	keys as ikeys,
} from 'idb-keyval';

const keyvalStore = createStore('keyval-store', 'keyval');
const fallbackName = (key: string) => `idbfallback::${key}`;

let idbAvailable = typeof window !== 'undefined' ? !!(window.indexedDB && typeof window.indexedDB.open === 'function') : true;

if (idbAvailable) {
	await iset('idb-test', 'test', keyvalStore)
		.catch(err => {
			console.error('idb error', err);
			console.error('indexedDB is unavailable. It will use localStorage.');
			idbAvailable = false;
		});
} else {
	console.error('indexedDB is unavailable. It will use localStorage.');
}

export async function get(key: string) {
	if (idbAvailable) return iget(key, keyvalStore);
	return JSON.parse(window.localStorage.getItem(fallbackName(key)) ?? 'null');
}

export async function set(key: string, val: any) {
	if (idbAvailable) return iset(key, val, keyvalStore);
	return window.localStorage.setItem(fallbackName(key), JSON.stringify(val));
}

export async function delMany(keys: string[], signal: AbortSignal) {
	signal.throwIfAborted();

	if (!idbAvailable) {
		for (const key of keys) window.localStorage.removeItem(fallbackName(key));
		return;
	}

	return idelMany(keys, (mode, callback) => keyvalStore(mode, async store => {
		// DB接続の待機中に中断された試行は、接続が開いても削除を始めない。
		signal.throwIfAborted();
		const abort = () => {
			try {
				store.transaction.abort();
			} catch (err) {
				// 既にトランザクションが完了していた場合は中断できない。
				if (!(err instanceof DOMException && err.name === 'InvalidStateError')) throw err;
			}
		};
		signal.addEventListener('abort', abort, { once: true });
		try {
			return await callback(store);
		} finally {
			signal.removeEventListener('abort', abort);
		}
	}));
}

export async function exist(key: string) {
	if (idbAvailable) {
		const keys = await ikeys(keyvalStore);
		return keys.includes(key);
	}
	return window.localStorage.getItem(fallbackName(key)) !== null;
}

export async function clear() {
	if (idbAvailable) return iclear(keyvalStore);
}
