/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CacheService } from '@/core/CacheService.js';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';
import { ApDbResolverService } from '@/core/activitypub/ApDbResolverService.js';
import { RedisKVCache } from '@/misc/cache.js';
import type { Redis } from 'ioredis';

function createRedisCache(memoryCacheLimit: number) {
	const store = new Map<string, string>();
	const redis = {
		get: vi.fn(async (key: string) => store.get(key) ?? null),
		set: vi.fn(async (key: string, value: string) => {
			store.set(key, value);
			return 'OK';
		}),
		del: vi.fn(async (key: string) => Number(store.delete(key))),
	};
	const fetcher = vi.fn(async (_key: string): Promise<string | null> => 'fetched');
	const cache = new RedisKVCache<string | null>(redis as unknown as Redis, 'test', {
		lifetime: 30 * 60 * 1000,
		memoryCacheLifetime: 60 * 1000,
		memoryCacheLimit,
		fetcher,
		toRedisConverter: value => JSON.stringify(value),
		fromRedisConverter: value => JSON.parse(value),
	});

	return { cache, fetcher, redis, store };
}

describe('RedisKVCache with L1 disabled', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const redisKey = 'kvcache:test:key';

	test('reads through to Redis and observes updates and deletion immediately', async () => {
		const { cache, redis, store } = createRedisCache(0);

		expect(await cache.get('key')).toBeUndefined();
		await cache.set('key', 'initial');
		expect(redis.set).toHaveBeenCalledExactlyOnceWith(redisKey, '"initial"', 'EX', 1800);
		expect(await cache.get('key')).toBe('initial');

		store.set(redisKey, '"updated"');
		expect(await cache.get('key')).toBe('updated');
		await cache.delete('key');
		expect(redis.del).toHaveBeenCalledExactlyOnceWith(redisKey);
		expect(await cache.get('key')).toBeUndefined();
		expect(redis.get.mock.calls).toEqual([[redisKey], [redisKey], [redisKey], [redisKey]]);
	});

	test.each(['fetched', null])('fetch caches %j in Redis and refresh replaces it', async value => {
		const { cache, fetcher, redis } = createRedisCache(0);
		fetcher.mockResolvedValueOnce(value);

		expect(await cache.fetch('key')).toBe(value);
		expect(redis.set).toHaveBeenCalledExactlyOnceWith(redisKey, JSON.stringify(value), 'EX', 1800);
		expect(await cache.fetch('key')).toBe(value);
		expect(fetcher).toHaveBeenCalledExactlyOnceWith('key');
		expect(redis.get).toHaveBeenCalledTimes(2);

		fetcher.mockResolvedValueOnce('refreshed');
		await cache.refresh('key');
		expect(await cache.fetch('key')).toBe('refreshed');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	test('fetch propagates a failed Redis write and retries the fetch on the next miss', async () => {
		const { cache, fetcher, redis } = createRedisCache(0);
		redis.set.mockRejectedValueOnce(new Error('Redis unavailable'));

		await expect(cache.fetch('key')).rejects.toThrow('Redis unavailable');
		expect(await cache.fetch('key')).toBe('fetched');
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	test('allocates no L1 or GC timer and leaves Redis data accessible after disposal', async () => {
		vi.useFakeTimers();
		const timerCount = vi.getTimerCount();
		const { cache, redis } = createRedisCache(0);
		await cache.set('key', 'retained in Redis');

		expect(cache['memoryCache']).toBeNull();
		expect(vi.getTimerCount()).toBe(timerCount);
		expect(() => cache.gc()).not.toThrow();
		expect(() => cache.dispose()).not.toThrow();
		expect(() => cache.dispose()).not.toThrow();
		expect(vi.getTimerCount()).toBe(timerCount);
		expect(redis.del).not.toHaveBeenCalled();
		expect(await cache.get('key')).toBe('retained in Redis');
	});

	test.each([-1, -Infinity, 0.5, Infinity, NaN])('rejects an invalid L1 capacity of %s', limit => {
		expect(() => createRedisCache(limit)).toThrow('memoryCacheLimit must be a non-negative integer');
	});
});

describe('role-specific cache capacities', () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test.each([
		{ role: 'combined', flag: undefined, users: 20_000, localUsers: 10_000, profile: 4_000, relationships: 5_000, followings: 2_000, publicKeys: 20_000, emojis: 20_000 },
		{ role: 'HTTP only', flag: 'MK_ONLY_SERVER', users: 20_000, localUsers: 10_000, profile: 4_000, relationships: 5_000, followings: 2_000, publicKeys: 5_000, emojis: 20_000 },
		{ role: 'queue only', flag: 'MK_ONLY_QUEUE', users: 20_000, localUsers: 2_000, profile: 1_000, relationships: 1_000, followings: 500, publicKeys: 20_000, emojis: 2_000 },
		{ role: 'streaming only', flag: 'MK_ONLY_STREAMING', users: 10_000, localUsers: 10_000, profile: 1_000, relationships: 5_000, followings: 2_000, publicKeys: 500, emojis: 10_000 },
	])('uses the expected L1 caps in $role mode', ({ flag, users, localUsers, profile, relationships, followings, publicKeys, emojis }) => {
		for (const roleFlag of ['MK_ONLY_QUEUE', 'MK_ONLY_SERVER', 'MK_ONLY_STREAMING']) {
			vi.stubEnv(roleFlag, flag === roleFlag ? 'true' : undefined);
		}

		const redis = {} as Redis;
		const redisForSub = new EventEmitter() as Redis;
		const cacheService = new CacheService(
			redis, redisForSub, {} as never, {} as never, {} as never, {} as never,
			{} as never, {} as never, {} as never, {} as never, {} as never,
		);
		const apDbResolverService = new ApDbResolverService(
			{} as never, {} as never, {} as never, {} as never, cacheService, {} as never, {} as never,
		);
		const customEmojiService = new CustomEmojiService(
			{} as never, redis, {} as never, {} as never, {} as never,
			{ getLogger: vi.fn() } as never, {} as never, {} as never, {} as never,
		);

		try {
			expect(cacheService.userByIdCache['limit']).toBe(users);
			expect(cacheService.uriPersonCache['limit']).toBe(users);
			expect(cacheService.localUserByNativeTokenCache['limit']).toBe(localUsers);
			expect(cacheService.localUserByIdCache['limit']).toBe(localUsers);
			expect(cacheService.userProfileCache['memoryCache']?.['limit']).toBe(profile);
			expect(cacheService.userMutingsCache['memoryCache']?.['limit']).toBe(relationships);
			expect(cacheService.userBlockingCache['memoryCache']?.['limit']).toBe(relationships);
			expect(cacheService.userBlockedCache['memoryCache']?.['limit']).toBe(relationships);
			expect(cacheService.renoteMutingsCache['memoryCache']?.['limit']).toBe(relationships);
			expect(cacheService.userFollowingsCache['memoryCache']?.['limit']).toBe(followings);
			expect(apDbResolverService['publicKeyCache']['limit']).toBe(publicKeys);
			expect(apDbResolverService['publicKeyByUserIdCache']['limit']).toBe(publicKeys);
			expect(customEmojiService['emojisCache']['limit']).toBe(emojis);
		} finally {
			customEmojiService.dispose();
			apDbResolverService.dispose();
			cacheService.dispose();
		}
	});
});
