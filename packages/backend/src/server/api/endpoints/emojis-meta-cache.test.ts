/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MetaEntityService } from '@/core/entities/MetaEntityService.js';
import { getInternalPubSubChannel } from '@/misc/redis-pubsub.js';
import type { Config } from '@/config.js';
import type { EmojiEntityService } from '@/core/entities/EmojiEntityService.js';
import type { SystemAccountService } from '@/core/SystemAccountService.js';
import type { MiAd } from '@/models/Ad.js';
import type { MiMeta } from '@/models/Meta.js';
import type { AdsRepository, EmojisRepository } from '@/models/_.js';
import type { Redis } from 'ioredis';
import EmojisEndpoint from './emojis.js';
import MetaEndpoint from './meta.js';

const config = { host: 'misskey.example' } as Config;

function redisFixture() {
	const bus = Object.assign(new EventEmitter(), { subscribe: vi.fn().mockResolvedValue(1) });
	return {
		bus,
		redis: bus as unknown as Redis,
		emit(channel: 'broadcast' | 'internal', type: string) {
			const topic = channel === 'internal' ? getInternalPubSubChannel(config.host) : config.host;
			bus.emit('message', topic, JSON.stringify({ channel, message: { type } }));
		},
	};
}

function emojiFixture() {
	const pubsub = redisFixture();
	const find = vi.fn().mockResolvedValue([{ name: 'first' }]);
	const pack = vi.fn(async (rows: { name: string }[]) => rows.map(({ name }) => ({ name })));
	const endpoint = new EmojisEndpoint(pubsub.redis, { find } as unknown as EmojisRepository, {
		packSimpleMany: pack,
	} as unknown as EmojiEntityService);
	return { ...pubsub, endpoint, find, pack, request: () => endpoint.exec({}, null, null) };
}

function metaFixture() {
	const pubsub = redisFixture();
	const instance = { name: 'first', policies: {} } as MiMeta;
	const fetch = vi.fn<() => Promise<MiAd[]>>().mockResolvedValue([]);
	const query = { where: vi.fn().mockReturnThis(), andWhere: vi.fn().mockReturnThis(), getMany: fetch };
	const proxy = vi.fn().mockResolvedValue({ username: 'proxy' });
	const service = new MetaEntityService(config, instance, {
		createQueryBuilder: () => query,
	} as unknown as AdsRepository, { fetch: proxy } as unknown as SystemAccountService, pubsub.redis);
	const endpoint = new MetaEndpoint(service);
	return { ...pubsub, instance, query, fetch, proxy, service, request: (params: { detail?: boolean } = { detail: false }) => endpoint.exec(params, null, null) };
}

beforeEach(() => {
	vi.stubEnv('NODE_ENV', 'production');
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(2026, 0, 1, 12));
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

describe('/api/emojis cache', () => {
	test('coalesces concurrent loads and reuses the packed catalog without subscribing to streaming', async () => {
		const { bus, find, pack, request } = emojiFixture();
		const expected = { emojis: [{ name: 'first' }] };
		expect(await Promise.all([request(), request(), request()])).toEqual([expected, expected, expected]);
		expect(await request()).toEqual(expected);
		expect(find).toHaveBeenCalledTimes(1);
		expect(pack).toHaveBeenCalledTimes(1);
		expect(bus.subscribe).not.toHaveBeenCalled();

		find.mockResolvedValue([{ name: 'second' }]);
		vi.setSystemTime(Date.now() + 60 * 1000 + 1);
		expect(await request()).toEqual({ emojis: [{ name: 'second' }] });
		expect(find).toHaveBeenCalledTimes(2);
	});

	test.each(['emojiAdded', 'emojiUpdated', 'emojiDeleted'])('invalidates on %s broadcasts', async type => {
		const { emit, find, request } = emojiFixture();
		await request();
		find.mockResolvedValue([]);
		emit('broadcast', type);
		expect(await request()).toEqual({ emojis: [] });
		expect(find).toHaveBeenCalledTimes(2);
	});

	test('ignores unrelated traffic and detaches its Redis listener on shutdown', async () => {
		const { bus, emit, endpoint, find, request } = emojiFixture();
		await request();
		emit('internal', 'metaUpdated');
		emit('broadcast', 'announcementCreated');
		await request();
		expect(find).toHaveBeenCalledTimes(1);

		expect(bus.listenerCount('message')).toBe(1);
		endpoint.onApplicationShutdown();
		expect(bus.listenerCount('message')).toBe(0);
	});

	test('prevents an invalidated load from overwriting the refreshed catalog', async () => {
		const { emit, find, request } = emojiFixture();
		const original = Promise.withResolvers<{ name: string }[]>();
		const started = Promise.withResolvers<void>();
		find.mockImplementationOnce(() => {
			started.resolve();
			return original.promise;
		});
		const oldRequest = request();
		await started.promise;

		find.mockResolvedValue([{ name: 'second' }]);
		emit('broadcast', 'emojiUpdated');
		expect(await request()).toEqual({ emojis: [{ name: 'second' }] });
		original.resolve([{ name: 'first' }]);
		await oldRequest;
		expect(await request()).toEqual({ emojis: [{ name: 'second' }] });
		expect(find).toHaveBeenCalledTimes(2);
	});

	test('retries after a repository failure', async () => {
		const { find, request } = emojiFixture();
		find.mockRejectedValueOnce(new Error('DB unavailable'));
		await expect(request()).rejects.toThrow('DB unavailable');
		await expect(request()).resolves.toEqual({ emojis: [{ name: 'first' }] });
	});

	test('bypasses the cache in the test environment', async () => {
		vi.stubEnv('NODE_ENV', 'test');
		const { bus, find, request } = emojiFixture();
		await request();
		find.mockResolvedValue([]);
		expect(await request()).toEqual({ emojis: [] });
		expect(bus.subscribe).not.toHaveBeenCalled();
	});
});

describe('/api/meta cache', () => {
	test('coalesces lite requests and refreshes the response after five seconds', async () => {
		const { instance, fetch, request } = metaFixture();
		const results = await Promise.all([request(), request(), request()]);
		expect(results.map(result => result.name)).toEqual(['first', 'first', 'first']);
		expect((await request()).name).toBe('first');
		expect(fetch).toHaveBeenCalledTimes(1);

		instance.name = 'second';
		vi.setSystemTime(Date.now() + 5000);
		expect((await request()).name).toBe('second');
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	test('invalidates on internal meta updates and detaches its listener on shutdown', async () => {
		const { bus, emit, instance, fetch, request, service } = metaFixture();
		await request();
		instance.name = 'second';
		emit('broadcast', 'emojiAdded');
		expect((await request()).name).toBe('first');
		emit('internal', 'metaUpdated');
		expect((await request()).name).toBe('second');
		expect(fetch).toHaveBeenCalledTimes(2);

		expect(bus.listenerCount('message')).toBe(1);
		service.onApplicationShutdown();
		expect(bus.listenerCount('message')).toBe(0);
	});

	test('keeps the new response cached when an invalidated query completes late', async () => {
		const { emit, instance, fetch, request } = metaFixture();
		const original = Promise.withResolvers<MiAd[]>();
		fetch.mockReturnValueOnce(original.promise);
		const oldRequest = request();

		emit('internal', 'metaUpdated');
		instance.name = 'second';
		expect((await request()).name).toBe('second');
		original.resolve([{ id: 'old', startsAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 1000) } as MiAd]);
		expect((await oldRequest).ads).toMatchObject([{ id: 'old' }]);
		expect((await request()).ads).toEqual([]);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	test('bypasses caching for detailed and explicitly supplied metadata', async () => {
		const { instance, service, fetch, proxy, request } = metaFixture();
		await request();
		instance.name = 'second';

		expect(await request({ detail: true })).toMatchObject({ name: 'second', proxyAccountName: 'proxy' });
		expect(await request({})).toMatchObject({ name: 'second', proxyAccountName: 'proxy' });
		expect((await service.pack({ ...instance, name: 'explicit' })).name).toBe('explicit');
		expect((await request()).name).toBe('first');
		expect(fetch).toHaveBeenCalledTimes(4);
		expect(proxy).toHaveBeenCalledTimes(2);
	});

	test('refreshes at both the start and the expiry of a scheduled ad', async () => {
		const { query, fetch, request } = metaFixture();
		const start = Date.now() + 1000;
		const end = start + 1000;
		const scheduled = { id: 'scheduled', startsAt: new Date(start), expiresAt: new Date(end) } as MiAd;
		fetch.mockResolvedValueOnce([scheduled]).mockResolvedValueOnce([scheduled]);

		expect((await request()).ads).toEqual([]);
		expect(query.andWhere).toHaveBeenCalledWith('ads.startsAt <= :startsBy', { startsBy: new Date(Date.now() + 5000) });
		vi.setSystemTime(start - 1);
		expect((await request()).ads).toEqual([]);
		vi.setSystemTime(start);
		expect((await request()).ads).toMatchObject([{ id: 'scheduled' }]);
		vi.setSystemTime(end);
		expect((await request()).ads).toEqual([]);
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	test('refreshes the weekday filter at local midnight', async () => {
		const { fetch, request } = metaFixture();
		const midnight = new Date(2026, 0, 2).getTime();
		vi.setSystemTime(midnight - 1000);
		await request();
		vi.setSystemTime(midnight);
		await request();
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	test('bypasses caching in the test environment', async () => {
		vi.stubEnv('NODE_ENV', 'test');
		const { bus, instance, fetch, request } = metaFixture();
		await request();
		instance.name = 'second';
		expect((await request()).name).toBe('second');
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(bus.listenerCount('message')).toBe(0);
	});
});
