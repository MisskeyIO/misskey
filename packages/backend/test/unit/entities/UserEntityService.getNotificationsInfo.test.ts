/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { loadConfig } from '@/config.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import type { Config } from '@/config.js';
import type {
	BlockingsRepository,
	FollowingsRepository,
	FollowRequestsRepository,
	MiMeta,
	MutingsRepository,
	PagesRepository,
	RenoteMutingsRepository,
	UserMemoRepository,
	UserNotePiningsRepository,
	UserProfilesRepository,
	UserSecurityKeysRepository,
	UsersRepository,
} from '@/models/_.js';
import type { RedisOptions } from 'ioredis';
import type { ModuleRef } from '@nestjs/core';

function createService(redis: Redis) {
	return new UserEntityService(
		mock<ModuleRef>(),
		mock<Config>(),
		mock<MiMeta>(),
		redis,
		mock<UsersRepository>(),
		mock<UserSecurityKeysRepository>(),
		mock<FollowingsRepository>(),
		mock<FollowRequestsRepository>(),
		mock<BlockingsRepository>(),
		mock<MutingsRepository>(),
		mock<RenoteMutingsRepository>(),
		mock<UserNotePiningsRepository>(),
		mock<UserProfilesRepository>(),
		mock<PagesRepository>(),
		mock<UserMemoRepository>(),
	);
}

function testRedisOptions(): RedisOptions {
	const port = process.env.MISSKEY_NOTIFICATIONS_TEST_REDIS_PORT;
	const options: RedisOptions = port === undefined ? loadConfig().redis : { host: '127.0.0.1', port: Number(port) };
	if (!options.host || !['127.0.0.1', 'localhost', '::1'].includes(options.host) || options.path || options.sentinels
		|| !options.port || !Number.isInteger(options.port) || options.port < 1 || options.port > 65535
		|| (port === undefined && options.port !== 56312)) {
		throw new Error('Notification tests require the local test Redis on port 56312 or MISSKEY_NOTIFICATIONS_TEST_REDIS_PORT.');
	}
	return options;
}

describe('UserEntityService.getNotificationsInfo', () => {
	const userId = 'user-1';
	const otherUserId = 'user-2';
	const streamKey = `notificationTimeline:${userId}`;
	const readKey = `latestReadNotification:${userId}`;
	const otherStreamKey = `notificationTimeline:${otherUserId}`;
	const otherReadKey = `latestReadNotification:${otherUserId}`;
	const older = '1000-8';
	const read = '1000-9';
	const newer = '1000-10';
	const newest = '1001-0';

	let redis: Redis;
	let service: UserEntityService;

	beforeEach(async ({ onTestFinished }) => {
		const client = new Redis({
			...testRedisOptions(),
			keyPrefix: `notification-info-test:${randomUUID()}:`,
			retryStrategy: () => null,
			connectTimeout: 3000,
			lazyConnect: true,
		});
		onTestFinished(async () => {
			try {
				if (client.status === 'ready') await client.del(streamKey, readKey, otherStreamKey, otherReadKey);
			} finally {
				client.disconnect();
			}
		});
		await client.connect();
		redis = client;
		service = createService(client);
	});

	async function addEntries(key: string, ids: string[]) {
		for (const id of ids) {
			await redis.xadd(key, id, 'data', '{}');
		}
	}

	async function expectUnreadAfterRead(unreadCount: number) {
		const range = vi.spyOn(redis, 'xrevrange');

		await expect(service.getNotificationsInfo(userId)).resolves.toEqual({ hasUnread: unreadCount > 0, unreadCount });
		expect(range).toHaveBeenCalledExactlyOnceWith(streamKey, '+', `(${read}`);
	}

	test.each([
		{ name: 'the read entry still exists', ids: [older, read, newer, newest], unreadCount: 2 },
		{ name: 'only entries at or before the read position remain', ids: [older, read], unreadCount: 0 },
		{ name: 'the stream is empty', ids: [], unreadCount: 0 },
	])('counts entries after the read position when $name', async ({ ids, unreadCount }) => {
		await addEntries(streamKey, ids);
		await redis.set(readKey, read);

		await expectUnreadAfterRead(unreadCount);
	});

	test.each([
		{ laterIds: [newer, newest], unreadCount: 2 },
		{ laterIds: [newer], unreadCount: 1 },
	])('counts $unreadCount unread entries after the read entry is deleted', async ({ laterIds, unreadCount }) => {
		await addEntries(streamKey, [older, read, ...laterIds]);
		await redis.set(readKey, read);
		expect(await redis.xdel(streamKey, read)).toBe(1);

		await expectUnreadAfterRead(unreadCount);
	});

	test('counts unread entries after the read entry is trimmed', async () => {
		await addEntries(streamKey, [older, read, newer, newest]);
		await redis.set(readKey, read);
		expect(await redis.xtrim(streamKey, 'MAXLEN', '=', 2)).toBe(2);

		await expectUnreadAfterRead(2);
	});

	test.each([
		{ ids: [older, read], unreadCount: 2 },
		{ ids: [], unreadCount: 0 },
	])('counts all $unreadCount entries without a read position', async ({ ids, unreadCount }) => {
		await addEntries(streamKey, ids);
		const length = vi.spyOn(redis, 'xlen');
		const range = vi.spyOn(redis, 'xrevrange');

		await expect(service.getNotificationsInfo(userId)).resolves.toEqual({ hasUnread: unreadCount > 0, unreadCount });
		expect(length).toHaveBeenCalledExactlyOnceWith(streamKey);
		expect(range).not.toHaveBeenCalled();
	});

	test('counts unread entries independently for each user', async () => {
		await addEntries(streamKey, [older, newer]);
		await addEntries(otherStreamKey, [older, read, newer, newest]);
		await redis.set(readKey, read);
		await redis.set(otherReadKey, older);

		await expect(service.getNotificationsInfo(userId)).resolves.toEqual({ hasUnread: true, unreadCount: 1 });
		await expect(service.getNotificationsInfo(otherUserId)).resolves.toEqual({ hasUnread: true, unreadCount: 3 });
	});
});
