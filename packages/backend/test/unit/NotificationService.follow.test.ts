/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { IdService } from '@/core/IdService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { PushNotificationService } from '@/core/PushNotificationService.js';
import { loadWebPush } from '@/misc/lazy-runtime-libraries.js';
import type { Config } from '@/config.js';
import type { CacheService } from '@/core/CacheService.js';
import type { GlobalEventService } from '@/core/GlobalEventService.js';
import type { UserListService } from '@/core/UserListService.js';
import type { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiMeta, MiUserProfile, SwSubscriptionsRepository, UsersRepository } from '@/models/_.js';
import type { Redis } from 'ioredis';

vi.mock('@/misc/lazy-runtime-libraries.js', () => ({ loadWebPush: vi.fn() }));

// Release just the two-second unread timer after changing the simulated stream.
const unread = vi.hoisted(() => ({ delivery: Promise.withResolvers<void>() }));
vi.mock('node:timers/promises', async importOriginal => {
	const timers = await importOriginal<typeof import('node:timers/promises')>();
	return {
		...timers,
		setTimeout: (...args: Parameters<typeof timers.setTimeout>) =>
			args[1] === 'unread notification' ? unread.delivery.promise : timers.setTimeout(...args),
	};
});

afterEach(() => {
	vi.restoreAllMocks();
});

const recipient = 'user-1';
const sender = 'user-2';
const streamId = '1000-1';
const timeline = `notificationTimeline:${recipient}`;

function setup() {
	unread.delivery = Promise.withResolvers<void>();
	const config = mock<Config>({ id: 'aidx', perUserNotificationsMaxCount: 100 });
	const redis = mock<Redis>();
	const events = mock<GlobalEventService>();
	const users = mock<UsersRepository>();
	const packer = mock<NotificationEntityService>();
	const caches = mock<CacheService>({
		userProfileCache: mock<CacheService['userProfileCache']>(),
		userMutingsCache: mock<CacheService['userMutingsCache']>(),
	});
	vi.mocked(caches.userProfileCache.fetch).mockResolvedValue(mock<MiUserProfile>({ notificationRecieveConfig: {} }));
	vi.mocked(caches.userMutingsCache.fetch).mockResolvedValue(new Set());
	packer.pack.mockResolvedValue(mock<Packed<'Notification'>>({ type: 'follow' }));
	const webPush = mock<Awaited<ReturnType<typeof loadWebPush>>>();
	vi.mocked(loadWebPush).mockResolvedValue(webPush);
	const push = new PushNotificationService(
		config, mock<MiMeta>({ enableServiceWorker: true, swPublicKey: 'public', swPrivateKey: 'private' }),
		redis, mock<SwSubscriptionsRepository>(), new LoggerService(),
	);
	const service = new NotificationService(config, redis, users, packer, new IdService(config), events, push, caches, mock<UserListService>());
	const row = { present: true, replaced: false, read: false, deleteDuringPush: false };
	redis.xadd.mockResolvedValue(streamId);
	redis.get.mockImplementation(async key => {
		if (key === `latestReadNotification:${recipient}`) return row.read ? streamId : null;
		if (row.deleteDuringPush) row.present = false;
		return JSON.stringify([{ endpoint: 'https://push.example.invalid/endpoint' }]);
	});
	redis.xrange.mockImplementation(async (key, start, end) => {
		expect([key, start, end]).toEqual([timeline, streamId, streamId]);
		if (!row.present) return [];
		const data = row.replaced ? '{}' : String(redis.xadd.mock.calls[0].at(-1));
		return [[streamId, ['data', data]]];
	});
	return { service, push, events, webPush, row, users, redis };
}

test.for(['packing', 'removed', 'replaced', 'read', 'unavailable', 'read-error', 'push-error', 'push', 'retained'])('checks a pending follow notification at dispatch (%s)', async (mode, { onTestFinished }) => {
	const { service, push, events, webPush, row, users, redis } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	row.present = mode !== 'packing';
	await service.createNotificationAsync(recipient, 'follow', {}, sender);
	expect(events.publishMainStream.mock.calls.map(call => call[1])).toEqual(mode === 'packing' ? [] : ['notification']);
	if (mode === 'removed') row.present = false;
	if (mode === 'unavailable') redis.xrange.mockRejectedValueOnce(new Error('Stream unavailable'));
	row.replaced = mode === 'replaced';
	row.read = mode === 'read';
	if (mode === 'read-error') redis.get.mockRejectedValueOnce(new Error('Read position unavailable'));
	if (mode === 'push-error') vi.spyOn(push, 'pushNotification').mockRejectedValueOnce(new Error('Push unavailable'));
	row.deleteDuringPush = mode === 'push';
	unread.delivery.resolve();
	await new Promise<void>(resolve => setImmediate(resolve));

	const deliver = mode === 'retained' || mode === 'push';
	expect(events.publishMainStream.mock.calls.filter(call => call[1] === 'unreadNotification')).toHaveLength(deliver || mode === 'push-error' ? 1 : 0);
	if (mode === 'push-error') expect(push.pushNotification).toHaveBeenCalledOnce();
	expect(users.findOneByOrFail).toHaveBeenCalledTimes(deliver ? 1 : 0);
	expect(webPush.sendNotification).toHaveBeenCalledTimes(mode === 'retained' ? 1 : 0);
	if (mode === 'retained') expect(redis.xrange).toHaveBeenCalledWith(timeline, streamId, streamId);
});
