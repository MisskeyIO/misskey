/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { IdService } from '@/core/IdService.js';
import { compareRedisStreamIds, NotificationService } from '@/core/NotificationService.js';
import NotificationsEndpoint from '@/server/api/endpoints/i/notifications.js';
import NotificationsGroupedEndpoint from '@/server/api/endpoints/i/notifications-grouped.js';
import MarkAllAsReadEndpoint from '@/server/api/endpoints/notifications/mark-all-as-read.js';
import type { Config } from '@/config.js';
import type { MiLocalUser } from '@/models/User.js';
import type { MiNotification } from '@/models/Notification.js';
import type { GlobalEventService } from '@/core/GlobalEventService.js';
import type { PushNotificationService } from '@/core/PushNotificationService.js';
import type { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import type { Redis } from 'ioredis';

const userId = 'read-all-test-user';
const idService = new IdService({ id: 'aidx' } as Config);

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(r => { resolve = r; });
	return { promise, resolve };
}

async function flushMicrotasks() {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

function trackSettled(promise: Promise<unknown>) {
	const state = { settled: false };
	promise.then(() => { state.settled = true; }, () => { state.settled = true; });
	return state;
}

function createService(opts: { latestRead: string | null; latest: string | null; set?: () => Promise<'OK'> }) {
	const redis = {
		get: vi.fn(async (key: string) => {
			expect(key).toBe(`latestReadNotification:${userId}`);
			return opts.latestRead;
		}),
		xrevrange: vi.fn(async (key: string) => {
			expect(key).toBe(`notificationTimeline:${userId}`);
			return opts.latest == null ? [] : [[opts.latest, []]];
		}),
		set: vi.fn(opts.set ?? (async () => 'OK' as const)),
	};
	const globalEventService = { publishMainStream: vi.fn() };
	const pushNotificationService = { pushNotification: vi.fn() };

	const service = new NotificationService(
		{} as Config,
		redis as unknown as Redis,
		{} as never,
		{} as never,
		idService,
		globalEventService as unknown as GlobalEventService,
		pushNotificationService as unknown as PushNotificationService,
		{} as never,
		{} as never,
	);

	return { service, redis, globalEventService, pushNotificationService };
}

describe('compareRedisStreamIds', () => {
	test('同一ミリ秒でシーケンスの桁数が異なっても数値として比較する', () => {
		expect(compareRedisStreamIds('1700000000000-9', '1700000000000-10')).toBe(-1);
		expect(compareRedisStreamIds('1700000000000-10', '1700000000000-9')).toBe(1);
	});

	test('時刻部分の桁数が異なっても数値として比較する', () => {
		expect(compareRedisStreamIds('999-5', '1000-0')).toBe(-1);
	});

	test('64bit シーケンスを精度を失わずに比較する', () => {
		expect(compareRedisStreamIds('1-18446744073709551614', '1-18446744073709551615')).toBe(-1);
	});

	test('同じ ID は等しい', () => {
		expect(compareRedisStreamIds('1700000000000-42', '1700000000000-42')).toBe(0);
	});
});

describe('NotificationService.readAllNotification', () => {
	test('既読位置の保存が完了してから readAllNotifications を発行して resolve する', async () => {
		const setDone = deferred<'OK'>();
		const { service, redis, globalEventService, pushNotificationService } = createService({
			latestRead: '1700000000000-1',
			latest: '1700000000001-0',
			set: () => setDone.promise,
		});

		const state = trackSettled(service.readAllNotification(userId));
		await flushMicrotasks();

		expect(redis.set).toHaveBeenCalledExactlyOnceWith(`latestReadNotification:${userId}`, '1700000000001-0');
		expect(globalEventService.publishMainStream).not.toHaveBeenCalled();
		expect(state.settled).toBe(false);

		setDone.resolve('OK');
		await flushMicrotasks();

		expect(state.settled).toBe(true);
		expect(globalEventService.publishMainStream).toHaveBeenCalledExactlyOnceWith(userId, 'readAllNotifications');
		expect(pushNotificationService.pushNotification).toHaveBeenCalledExactlyOnceWith(userId, 'readAllNotifications', undefined);
	});

	test('同一ミリ秒でシーケンスの桁が増えた新着も未読として既読化する', async () => {
		const { service, redis, globalEventService } = createService({
			latestRead: '1700000000000-9',
			latest: '1700000000000-10',
		});

		await service.readAllNotification(userId);

		expect(redis.set).toHaveBeenCalledExactlyOnceWith(`latestReadNotification:${userId}`, '1700000000000-10');
		expect(globalEventService.publishMainStream).toHaveBeenCalledExactlyOnceWith(userId, 'readAllNotifications');
	});

	test('未読がなければ保存もイベント発行もしない', async () => {
		const { service, redis, globalEventService } = createService({
			latestRead: '1700000000000-10',
			latest: '1700000000000-10',
		});

		await service.readAllNotification(userId);

		expect(redis.set).not.toHaveBeenCalled();
		expect(globalEventService.publishMainStream).not.toHaveBeenCalled();
	});

	test('既読位置を古い ID で巻き戻さない', async () => {
		const { service, redis } = createService({
			latestRead: '1700000000000-10',
			latest: '1700000000000-9',
		});

		await service.readAllNotification(userId);

		expect(redis.set).not.toHaveBeenCalled();
	});

	test('force のときは未読がなくても readAllNotifications を発行する', async () => {
		const { service, redis, globalEventService } = createService({
			latestRead: '1700000000000-10',
			latest: '1700000000000-10',
		});

		await service.readAllNotification(userId, true);

		expect(redis.set).not.toHaveBeenCalled();
		expect(globalEventService.publishMainStream).toHaveBeenCalledExactlyOnceWith(userId, 'readAllNotifications');
	});

	test('既読位置が未保存なら最新 ID を保存する', async () => {
		const { service, redis, globalEventService } = createService({
			latestRead: null,
			latest: '1700000000000-3',
		});

		await service.readAllNotification(userId);

		expect(redis.set).toHaveBeenCalledExactlyOnceWith(`latestReadNotification:${userId}`, '1700000000000-3');
		expect(globalEventService.publishMainStream).toHaveBeenCalledExactlyOnceWith(userId, 'readAllNotifications');
	});

	test('通知が 1 件もなければ何もしない', async () => {
		const { service, redis, globalEventService } = createService({ latestRead: null, latest: null });

		await service.readAllNotification(userId, true);

		expect(redis.set).not.toHaveBeenCalled();
		expect(globalEventService.publishMainStream).not.toHaveBeenCalled();
	});
});

describe('NotificationService の遅延 unreadNotification', () => {
	// test 通知は待ち時間 0 で未読チェックが走る
	async function createTestNotification(latestRead: string, newStreamId: string) {
		const redis = {
			xadd: vi.fn(async () => newStreamId),
			get: vi.fn(async () => latestRead),
		};
		const packed = { id: 'packed-notification', type: 'test' };
		const globalEventService = { publishMainStream: vi.fn() };
		const pushNotificationService = { pushNotification: vi.fn() };
		const service = new NotificationService(
			{ perUserNotificationsMaxCount: 500 } as Config,
			redis as unknown as Redis,
			{} as never,
			{ pack: vi.fn(async () => packed) } as unknown as NotificationEntityService,
			idService,
			globalEventService as unknown as GlobalEventService,
			pushNotificationService as unknown as PushNotificationService,
			{ userProfileCache: { fetch: vi.fn(async () => ({ notificationRecieveConfig: {} })) } } as never,
			{} as never,
		);

		await service.createNotificationAsync(userId, 'test', {});
		await vi.waitFor(() => expect(redis.get).toHaveBeenCalledExactlyOnceWith(`latestReadNotification:${userId}`));
		await flushMicrotasks();

		return { packed, globalEventService, pushNotificationService };
	}

	test('同一ミリ秒で新着のシーケンスの桁が増えた場合は unreadNotification と push を発行する', async () => {
		const { packed, globalEventService, pushNotificationService } = await createTestNotification('1700000000000-9', '1700000000000-10');

		expect(globalEventService.publishMainStream).toHaveBeenCalledWith(userId, 'unreadNotification', packed);
		expect(pushNotificationService.pushNotification).toHaveBeenCalledExactlyOnceWith(userId, 'notification', packed);
	});

	test.each([
		['新着と同じ', '1700000000000-10', '1700000000000-10'],
		['新着より新しい', '1700000000000-10', '1700000000000-9'],
	])('既読位置が%sなら unreadNotification も push も発行しない', async (_name, latestRead, newStreamId) => {
		const { packed, globalEventService, pushNotificationService } = await createTestNotification(latestRead, newStreamId);

		expect(globalEventService.publishMainStream).toHaveBeenCalledExactlyOnceWith(userId, 'notification', packed);
		expect(pushNotificationService.pushNotification).not.toHaveBeenCalled();
	});
});

describe('既読化するエンドポイントは既読処理の完了を待ってから応答する', () => {
	const me = { id: userId } as MiLocalUser;
	const storedNotification = {
		id: idService.gen(Date.UTC(2026, 11, 1)),
		createdAt: new Date(Date.UTC(2026, 11, 1)).toISOString(),
		type: 'test',
	} satisfies MiNotification;

	function createDeps() {
		const readDone = deferred<void>();
		const notificationService = {
			getNotifications: vi.fn(async () => [storedNotification]),
			readAllNotification: vi.fn(() => readDone.promise),
		};
		const notificationEntityService = {
			packMany: vi.fn(async () => []),
			packGroupedMany: vi.fn(async () => []),
		};
		return {
			readDone,
			notificationService,
			deps: [
				idService,
				notificationEntityService as unknown as NotificationEntityService,
				notificationService as unknown as NotificationService,
			] as const,
		};
	}

	test.each([
		['i/notifications', NotificationsEndpoint],
		['i/notifications-grouped', NotificationsGroupedEndpoint],
	] as const)('%s', async (_name, Endpoint) => {
		const { readDone, notificationService, deps } = createDeps();
		const endpoint = new Endpoint(...deps);

		const state = trackSettled(endpoint.exec({}, me, null));
		await flushMicrotasks();

		expect(notificationService.readAllNotification).toHaveBeenCalledExactlyOnceWith(userId);
		expect(state.settled).toBe(false);

		readDone.resolve();
		await flushMicrotasks();
		expect(state.settled).toBe(true);
	});

	test('notifications/mark-all-as-read', async () => {
		const { readDone, notificationService } = createDeps();
		const endpoint = new MarkAllAsReadEndpoint(notificationService as unknown as NotificationService);

		const state = trackSettled(endpoint.exec({}, me, null));
		await flushMicrotasks();

		expect(notificationService.readAllNotification).toHaveBeenCalledExactlyOnceWith(userId, true);
		expect(state.settled).toBe(false);

		readDone.resolve();
		await flushMicrotasks();
		expect(state.settled).toBe(true);
	});
});
