/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';
import { ref } from 'vue';
import { apiUrl } from '@@/js/config.js';
import { time as gtagTime } from 'vue-gtag';
import { $i } from '@/i.js';
import { miLocalStorage } from '@/local-storage.js';
import { instance } from '@/instance.js';
import { observeApiPostDate, readClock } from '@/utility/relative-time-clock.js';
export const pendingApiRequestsCount = ref(0);

let id: string | null = miLocalStorage.getItem('id');
export function generateClientTransactionId(initiator: string) {
	if (id === null) {
		id = crypto.randomUUID().replaceAll('-', '');
		miLocalStorage.setItem('id', id);
	}

	// ハイフンが含まれている場合は除去
	if (id.includes('-')) {
		id = id.replaceAll('-', '');
		miLocalStorage.setItem('id', id);
	}

	return `${id}-${initiator}-${crypto.randomUUID().replaceAll('-', '')}`;
}

function handleResponse<_ResT>(
	resolve: (value: (_ResT | PromiseLike<_ResT>)) => void,
	reject: (reason?: any) => void,
	onSuccess?: (response: globalThis.Response) => void,
): (response: globalThis.Response) => Promise<void> {
	return async (res) => {
		if (res.ok) {
			const body = res.status === 204 ? undefined : await res.json();
			onSuccess?.(res);
			resolve(body);
		} else {
			// エラー応答で JSON.parse に失敗した場合は HTTP ステータスコードとメッセージを返す
			const body = await res
				.json()
				.catch(() => ({ statusCode: res.status, message: res.statusText }));
			reject(typeof body.error === 'object' ? body.error : body);
		}
	};
}

export type Endpoint = keyof Misskey.Endpoints;

export type Request<E extends Endpoint> = Misskey.Endpoints[E]['req'];

export type AnyRequest<E extends Endpoint | (string & unknown)> =
	(E extends Endpoint ? Request<E> : never) | object;

export type Response<E extends Endpoint | (string & unknown), P extends AnyRequest<E>> =
	E extends Endpoint
	? P extends Request<E> ? Misskey.api.SwitchCaseResponseType<E, P> : never
	: object;

// Implements Misskey.api.ApiClient.request
export function misskeyApi<
	ResT = void,
	E extends keyof Misskey.Endpoints = keyof Misskey.Endpoints,
	P extends Misskey.Endpoints[E]['req'] = Misskey.Endpoints[E]['req'],
	_ResT = ResT extends void ? Misskey.api.SwitchCaseResponseType<E, P> : ResT,
>(
	endpoint: E,
	data: P & { i?: string | null; } = {} as any,
	token?: string | null | undefined,
	signal?: AbortSignal,
	initiator = 'misskey',
): Promise<_ResT> {
	if (endpoint.includes('://')) throw new Error('invalid endpoint');
	pendingApiRequestsCount.value++;

	const credential = token !== undefined ? token : $i ? $i.token : undefined;

	const onFinally = () => {
		pendingApiRequestsCount.value--;
	};

	const promise = new Promise<_ResT>((resolve, reject) => {
		// Append a credential
		if ($i) data.i = $i.token;
		if (token !== undefined) data.i = token;

		// Send request
		const started = readClock();
		window.fetch(`${apiUrl}/${endpoint}`, {
			method: 'POST',
			body: JSON.stringify(data),
			credentials: 'include',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': credential ? `Bearer ${credential}` : 'anonymous',
				'X-Client-Transaction-Id': generateClientTransactionId(initiator),
			},
			signal,
		}).then(res => {
			if (instance.googleAnalyticsId) {
				gtagTime({
					event_category: 'api',
					event_label: `/${endpoint}`,
					value: Date.now() - started.wallTime,
				});
			}
			return res;
		}).then(handleResponse(resolve, reject, res => observeApiPostDate(res, started))).catch(reject);
	});

	promise.then(onFinally, onFinally);

	return promise;
}

// Implements Misskey.api.ApiClient.request
export function misskeyApiGet<
	ResT = void,
	E extends keyof Misskey.Endpoints = keyof Misskey.Endpoints,
	P extends Misskey.Endpoints[E]['req'] = Misskey.Endpoints[E]['req'],
	_ResT = ResT extends void ? Misskey.api.SwitchCaseResponseType<E, P> : ResT,
>(
	endpoint: E,
	data: P = {} as any,
	initiator = 'misskey',
	signal?: AbortSignal,
): Promise<_ResT> {
	pendingApiRequestsCount.value++;

	const onFinally = () => {
		pendingApiRequestsCount.value--;
	};

	const query = new URLSearchParams(data as any);

	const promise = new Promise<_ResT>((resolve, reject) => {
		// Send request
		const initiateTime = Date.now();
		window.fetch(`${apiUrl}/${endpoint}?${query}`, {
			method: 'GET',
			credentials: 'include',
			headers: {
				'Authorization': 'anonymous',
				'X-Client-Transaction-Id': generateClientTransactionId(initiator),
			},
			signal,
		}).then(res => {
			if (instance.googleAnalyticsId) {
				gtagTime({
					event_category: 'api-get',
					event_label: `/${endpoint}?${query}`,
					value: Date.now() - initiateTime,
				});
			}
			return res;
		}).then(handleResponse(resolve, reject)).catch(reject);
	});

	promise.then(onFinally, onFinally);

	return promise;
}
