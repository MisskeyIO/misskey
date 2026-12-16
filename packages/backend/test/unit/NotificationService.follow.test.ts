/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ReplyError } from 'ioredis';
import { afterEach, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { IdService } from '@/core/IdService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { NotificationService } from '@/core/NotificationService.js';
import { PushNotificationService } from '@/core/PushNotificationService.js';
import { logManager } from '@/logging/logging-runtime.js';
import { loadWebPush } from '@/misc/lazy-runtime-libraries.js';
import { allSettled } from '@/misc/promise-tracker.js';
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
	const ids = new IdService(config);
	vi.spyOn(ids, 'parseFull').mockReturnValue({ date: 1000, additional: 1n });
	const service = new NotificationService(config, redis, users, packer, ids, events, push, caches, mock<UserListService>());
	const row = { present: true, replaced: false, read: false, deleteDuringPush: false, readDuringPush: false };
	const check = vi.fn(async () => {
		if (!row.present || row.replaced) return 0;
		return row.read ? streamId : 1;
	});
	const reader = mock<Redis>();
	reader.eval.mockImplementation(async () => check());
	redis.duplicate.mockReturnValue(reader);
	redis.eval.mockResolvedValue(streamId);
	redis.get.mockImplementation(async key => {
		if (key === `latestReadNotification:${recipient}`) return row.read ? streamId : null;
		if (row.deleteDuringPush) row.present = false;
		if (row.readDuringPush) row.read = true;
		return JSON.stringify([{ endpoint: 'https://push.example.invalid/endpoint' }]);
	});
	return { service, push, events, webPush, row, users, redis, reader, check, packer };
}

test.for([
	'packing', 'removed', 'replaced', 'read', 'unavailable', 'transient', 'push-error', 'push', 'read-during-push', 'retained',
])('checks a pending follow notification at dispatch (%s)', async (mode, { onTestFinished }) => {
	const { service, push, events, webPush, row, users, redis, reader, check } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	row.present = mode !== 'packing';
	await service.createNotificationAsync(recipient, 'follow', {}, sender);
	expect(events.publishMainStream.mock.calls.map(call => call[1])).toEqual(mode === 'packing' ? [] : ['notification']);
	if (mode === 'removed') row.present = false;
	if (mode === 'unavailable') check.mockRejectedValue(new Error('Stream unavailable'));
	if (mode === 'transient') check.mockRejectedValueOnce(new Error('Stream unavailable'));
	row.replaced = mode === 'replaced';
	row.read = mode === 'read';
	if (mode === 'push-error') vi.spyOn(push, 'pushNotification').mockRejectedValueOnce(new Error('Push unavailable'));
	row.deleteDuringPush = mode === 'push';
	row.readDuringPush = mode === 'read-during-push';
	unread.delivery.resolve();
	await new Promise<void>(resolve => setImmediate(resolve));

	const delivered = mode === 'retained' || mode === 'transient';
	const unreadSent = delivered || mode === 'push' || mode === 'read-during-push';
	expect(events.publishMainStream.mock.calls.filter(call => call[1] === 'unreadNotification')).toHaveLength(unreadSent || mode === 'push-error' ? 1 : 0);
	if (mode === 'push-error') expect(push.pushNotification).toHaveBeenCalledOnce();
	expect(users.findOneByOrFail).toHaveBeenCalledTimes(unreadSent ? 1 : 0);
	expect(webPush.sendNotification).toHaveBeenCalledTimes(delivered ? 1 : 0);
	if (mode === 'unavailable') expect(check).toHaveBeenCalledTimes(3);
	if (mode === 'transient') expect(check).toHaveBeenCalledTimes(4);
	if (mode === 'retained') {
		expect(redis.duplicate).toHaveBeenCalledOnce();
		const read = reader.eval.mock.calls;
		expect(read.map(args => args.at(-1))).toEqual(['0', '1', '1']);
		expect(read.every(args => args[2] === timeline && args[4] === `latestReadNotification:${recipient}`)).toBe(true);
	}
});

test('does not revive the unread badge when read-all completes during the delayed stream check', async ({ onTestFinished }) => {
	const { service, push, events, webPush, row, redis, check } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	await service.createNotificationAsync(recipient, 'follow', {}, sender);
	redis.xrevrange.mockResolvedValue([[streamId, ['data', 'notification']]]);
	redis.set.mockImplementation(async () => {
		row.read = true;
		return 'OK';
	});
	check.mockImplementationOnce(async () => {
		await service.readAllNotification(recipient);
		return row.read ? streamId : 1;
	});
	unread.delivery.resolve();
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(events.publishMainStream.mock.calls.map(call => call[1])).toEqual(['notification', 'readAllNotifications']);
	expect(webPush.sendNotification).not.toHaveBeenCalled();
});

test('rechecks an expired delivery decision before publishing', async ({ onTestFinished }) => {
	const { service, push, events, webPush, check, row } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	await service.createNotificationAsync(recipient, 'follow', {}, sender);
	const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
	check.mockImplementationOnce(async () => {
		clock.mockReturnValue(2000);
		row.present = false;
		return 1;
	});
	unread.delivery.resolve();
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(check).toHaveBeenCalledTimes(3);
	expect(events.publishMainStream.mock.calls.map(call => call[1])).toEqual(['notification']);
	expect(webPush.sendNotification).not.toHaveBeenCalled();
});

test('preserves the creation time on an ID collision and stops a retry blocked by cleanup', async ({ onTestFinished }) => {
	const { service, push, events, redis, packer } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	redis.eval.mockRejectedValueOnce(new ReplyError('ERR The ID specified in XADD is equal or smaller than the target stream top item'))
		.mockResolvedValueOnce(0);
	await expect(service.createNotificationAsync(recipient, 'follow', {}, sender)).resolves.toBeNull();
	expect(redis.eval).toHaveBeenCalledTimes(2);
	expect(redis.eval.mock.calls[1][4]).toBe(redis.eval.mock.calls[0][4]);
	expect(packer.pack).not.toHaveBeenCalled();
	expect(events.publishMainStream).not.toHaveBeenCalled();
});

test('does not retry an unrelated write failure as an ID collision', async ({ onTestFinished }) => {
	const { service, push, redis } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	redis.eval.mockRejectedValueOnce(new ReplyError('ERR cannot append'));
	await expect(service.createNotificationAsync(recipient, 'follow', {}, sender)).rejects.toThrow('cannot append');
	expect(redis.eval).toHaveBeenCalledOnce();
});

test('does not deliver when Redis returns an unexpected stream ID', async ({ onTestFinished }) => {
	const { service, push, redis, events } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	redis.eval.mockResolvedValueOnce('1000-2');
	await expect(service.createNotificationAsync(recipient, 'follow', {}, sender)).rejects.toThrow('Unexpected follow notification stream ID');
	expect(events.publishMainStream).not.toHaveBeenCalled();
});

test('keeps the ordinary stream path and suppresses unread events on a read-position error', async ({ onTestFinished }) => {
	const { service, push, redis, events } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	redis.xadd.mockResolvedValue(streamId);
	redis.get.mockRejectedValueOnce(new Error('Read position unavailable'));
	await service.createNotificationAsync(recipient, 'test', {});
	unread.delivery.resolve();
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(redis.eval).not.toHaveBeenCalled();
	expect(redis.xadd).toHaveBeenCalledOnce();
	expect(events.publishMainStream.mock.calls.map(call => call[1])).toEqual(['notification']);
});

test('opens a fresh reader after a timeout and disposes it without closing the writer', async ({ onTestFinished }) => {
	const { service, push, events, redis, reader, check } = setup();
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	onTestFinished(() => {
		service.dispose();
		push.dispose();
		vi.useRealTimers();
	});
	const next = mock<Redis>();
	next.eval.mockResolvedValue(1);
	redis.duplicate.mockReturnValueOnce(reader).mockReturnValueOnce(next);
	const stalled = Promise.withResolvers<1>();
	check.mockReturnValueOnce(stalled.promise);
	const pending = service.createNotificationAsync(recipient, 'follow', {}, sender);
	await vi.advanceTimersByTimeAsync(1001);
	await expect(pending).resolves.toMatchObject({ type: 'follow' });
	expect(reader.disconnect).toHaveBeenCalledOnce();
	// Only the service may retry, on a fresh socket with a new deadline.
	const [options] = redis.duplicate.mock.calls[0];
	expect(options?.autoResendUnfulfilledCommands).toBe(false);
	expect(options?.retryStrategy?.(1)).toBeNull();
	expect(options?.sentinelRetryStrategy?.(1)).toBeNull();
	expect(options?.reconnectOnError?.(new ReplyError('READONLY'))).toBe(false);
	expect(next.eval).toHaveBeenCalledOnce();
	stalled.resolve(1);
	service.dispose();
	expect(next.disconnect).toHaveBeenCalledOnce();
	expect(redis.disconnect).not.toHaveBeenCalled();
	expect(events.publishMainStream.mock.calls.map(call => call[1])).toEqual(['notification']);
	expect(vi.getTimerCount()).toBe(0);
});

test('a late failure on the old reader leaves the concurrent replacement connected', async ({ onTestFinished }) => {
	const { service, push, redis, reader, events, check } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	const replacement = mock<Redis>();
	replacement.eval.mockResolvedValue(1);
	redis.duplicate.mockReturnValueOnce(reader).mockReturnValueOnce(replacement);
	const first = Promise.withResolvers<1>();
	const late = Promise.withResolvers<1>();
	check.mockReturnValueOnce(first.promise).mockReturnValueOnce(late.promise);
	const send = service.createNotificationAsync(recipient, 'follow', {}, sender);
	const concurrent = service.createNotificationAsync('user-3', 'follow', {}, sender);
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(reader.eval).toHaveBeenCalledTimes(2);

	first.reject(new Error('Connection closed'));
	await expect(send).resolves.toMatchObject({ type: 'follow' });
	late.reject(new Error('Old command timed out'));
	await expect(concurrent).resolves.toMatchObject({ type: 'follow' });

	expect(redis.duplicate).toHaveBeenCalledTimes(2);
	expect(reader.disconnect).toHaveBeenCalledOnce();
	expect(replacement.eval).toHaveBeenCalledTimes(2);
	expect(replacement.disconnect).not.toHaveBeenCalled();
	expect(redis.eval).toHaveBeenCalledTimes(2);
	expect(events.publishMainStream).toHaveBeenCalledTimes(2);
	service.dispose();
	expect(replacement.disconnect).toHaveBeenCalledOnce();
	expect(redis.disconnect).not.toHaveBeenCalled();
});

test.for(['setup', 'client-timeout'])('replaces a failed verification reader after %s without repeating the write', async (mode, { onTestFinished }) => {
	const { service, push, redis, reader, events } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	const replacement = mock<Redis>();
	replacement.eval.mockResolvedValue(1);
	if (mode === 'setup') {
		redis.duplicate.mockImplementationOnce(() => { throw new Error('Reader creation failed'); });
	} else {
		reader.eval.mockRejectedValueOnce(new Error('Command timed out'));
		redis.duplicate.mockReturnValueOnce(reader);
	}
	redis.duplicate.mockReturnValueOnce(replacement);
	await expect(service.createNotificationAsync(recipient, 'follow', {}, sender)).resolves.toMatchObject({ type: 'follow' });
	expect(reader.disconnect).toHaveBeenCalledTimes(mode === 'setup' ? 0 : 1);
	expect(replacement.eval).toHaveBeenCalledOnce();
	expect(redis.eval).toHaveBeenCalledOnce();
	expect(redis.disconnect).not.toHaveBeenCalled();
	expect(events.publishMainStream).toHaveBeenCalledOnce();
});

test('a failed background follow write logs one warning without the Redis payload or a second write', async ({ onTestFinished }) => {
	const { service, push, redis, events, packer } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	const write = vi.spyOn(logManager, 'write').mockImplementation(() => {});
	redis.eval.mockRejectedValueOnce(new Error('Command timed out: dummy-notification-data'));
	service.createNotification(recipient, 'follow', {}, sender);
	await allSettled();

	expect(redis.eval).toHaveBeenCalledOnce();
	expect(packer.pack).not.toHaveBeenCalled();
	expect(events.publishMainStream).not.toHaveBeenCalled();
	expect(write).toHaveBeenCalledOnce();
	const [entry] = write.mock.calls[0];
	expect(entry).toMatchObject({ level: 'warn', message: 'Failed to create a notification.' });
	expect(entry.error).toBeUndefined();
	expect(entry.attributes).toBeUndefined();
	expect(entry.compatibility?.data).toBeUndefined();
});

test('limits retries for repeated temporary refusals and never retries an ambiguous timeout', async ({ onTestFinished }) => {
	const { service, push, redis } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	redis.eval.mockRejectedValue(new ReplyError('LOADING dataset'));
	await expect(service.createNotificationAsync(recipient, 'follow', {}, sender)).rejects.toThrow('LOADING');
	expect(redis.eval).toHaveBeenCalledTimes(2);
	redis.xadd.mockRejectedValueOnce(new Error('Command timed out'));
	await expect(service.createNotificationAsync(recipient, 'test', {})).rejects.toThrow('Command timed out');
	expect(redis.xadd).toHaveBeenCalledOnce();
});

test('stops waiting after two unanswered checks and ignores late success', async ({ onTestFinished }) => {
	const { service, push, events, webPush, check, redis, reader } = setup();
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	onTestFinished(() => {
		service.dispose();
		push.dispose();
		vi.useRealTimers();
	});
	const unanswered = Promise.withResolvers<1>();
	check.mockReturnValue(unanswered.promise);
	let completed = false;
	const pending = service.createNotificationAsync(recipient, 'follow', {}, sender).then(result => {
		completed = true;
		return result;
	});
	await vi.advanceTimersByTimeAsync(2100);
	expect(completed).toBe(true);
	await expect(pending).resolves.toBeNull();
	expect(check).toHaveBeenCalledTimes(2);
	expect(redis.duplicate).toHaveBeenCalledTimes(2);
	expect(reader.disconnect).toHaveBeenCalledTimes(2);
	expect(redis.disconnect).not.toHaveBeenCalled();
	unanswered.resolve(1);
	unread.delivery.resolve();
	await vi.advanceTimersByTimeAsync(1);
	expect(events.publishMainStream).not.toHaveBeenCalled();
	expect(webPush.sendNotification).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});

test.for(['follow', 'test'] as const)('recovers from a transient Redis refusal when storing a %s notification', async (type, { onTestFinished }) => {
	const { service, push, redis, events } = setup();
	onTestFinished(() => {
		service.dispose();
		push.dispose();
	});
	const temporary = new ReplyError('TRYAGAIN retry later');
	if (type === 'follow') {
		redis.eval.mockRejectedValueOnce(temporary);
	} else {
		redis.xadd.mockRejectedValueOnce(temporary).mockResolvedValueOnce(streamId);
	}
	await expect(service.createNotificationAsync(recipient, type, {}, sender)).resolves.toMatchObject({ type });
	const writes = type === 'follow' ? redis.eval.mock.calls.filter(args => args[1] === 2) : redis.xadd.mock.calls;
	expect(writes).toHaveLength(2);
	expect(events.publishMainStream.mock.calls.map(call => call[1])).toEqual(['notification']);
});
