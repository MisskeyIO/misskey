/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MemoryKVCache, MemorySingleCache, RedisKVCache } from '@/misc/cache.js';
import type { Redis } from 'ioredis';

describe('misc:MemoryKVCache', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('set and get returns the value within lifetime', () => {
		const cache = new MemoryKVCache<string>(1000);
		cache.set('key', 'value');
		expect(cache.get('key')).toBe('value');
		cache.dispose();
	});

	test('get accepts the exact lifetime boundary and removes expired entries', () => {
		const cache = new MemoryKVCache<string>(1000, 2);
		cache.set('key', 'value');
		vi.advanceTimersByTime(1000);
		expect(cache.get('key')).toBe('value');
		vi.advanceTimersByTime(1);
		expect(cache.get('key')).toBeUndefined();
		expect([...cache.entries]).toEqual([]);
		cache.dispose();
	});

	test('delete removes the entry', () => {
		const cache = new MemoryKVCache<string>(1000);
		cache.set('key', 'value');
		cache.delete('key');
		expect(cache.get('key')).toBeUndefined();
		cache.dispose();
	});

	test('keeps current behavior when limit is omitted', () => {
		const cache = new MemoryKVCache<number>(1000 * 60);
		cache.set('a', 1);
		cache.set('b', 2);
		cache.set('c', 3);
		expect(cache.get('a')).toBe(1);
		expect(cache.get('b')).toBe(2);
		expect(cache.get('c')).toBe(3);
		cache.dispose();
	});

	test('evicts least recently used entry when limit is reached', () => {
		const cache = new MemoryKVCache<number>(1000 * 60, 2);
		cache.set('a', 1);
		cache.set('b', 2);
		expect(cache.get('a')).toBe(1);
		cache.set('c', 3);
		expect(cache.get('a')).toBe(1);
		expect(cache.get('b')).toBeUndefined();
		expect(cache.get('c')).toBe(3);
		cache.dispose();
	});

	test('updating an existing key at capacity keeps both keys and refreshes recency', () => {
		const cache = new MemoryKVCache<number>(1000, 2);
		cache.set('a', 1);
		cache.set('b', 2);

		assert.deepStrictEqual([...cache.entries].map(([key, entry]) => [key, entry.value]), [['a', 1], ['b', 2]]);

		cache.set('a', 3);
		expect([...cache.entries].map(([key]) => key)).toEqual(['a', 'b']);

		cache.set('c', 4);
		expect(cache.get('b')).toBeUndefined();
		expect(cache.get('a')).toBe(3);
		expect(cache.get('c')).toBe(4);
		cache.dispose();
	});

	test.each([0, -1, Number.NaN, -Infinity])('rejects a limit of %s at construction', limit => {
		const timerCount = vi.getTimerCount();
		expect(() => new MemoryKVCache<number>(1000, limit)).toThrow('Limit must be greater than 0');
		expect(vi.getTimerCount()).toBe(timerCount);
	});

	test.each([Infinity, 1.5])('accepts a limit of %s', limit => {
		const cache = new MemoryKVCache<number>(1000, limit);
		cache.set('a', 1);
		expect(cache.get('a')).toBe(1);
		cache.dispose();
	});

	test.each([
		{ name: 'deletion', key: 'b', remove: (cache: MemoryKVCache<number>) => cache.delete('b') },
		{ name: 'eviction', key: 'a', remove: (cache: MemoryKVCache<number>) => cache.set('d', 4) },
		{ name: 'GC', key: 'a', remove: (cache: MemoryKVCache<number>) => {
			vi.advanceTimersByTime(500);
			cache.gc();
		} },
	])('clears both links after $name', ({ key, remove }) => {
		const cache = new MemoryKVCache<number>(1000, 3);
		try {
			cache.set('a', 1);
			vi.advanceTimersByTime(500);
			cache.set('b', 2);
			cache.set('c', 3);
			const entry = cache['cache'].get(key);
			expect(entry?.newer).toBeDefined();

			remove(cache);

			expect(cache['cache'].has(key)).toBe(false);
			expect(entry?.older).toBeUndefined();
			expect(entry?.newer).toBeUndefined();
			expect(cache.get('c')).toBe(3);
		} finally {
			cache.dispose();
		}
	});

	test('runs periodic GC and stops it on dispose', () => {
		const cache = new MemoryKVCache<number>(1000, 1);
		const interval = 3 * 60 * 1000;
		cache.set('key', 1);
		vi.advanceTimersByTime(interval);
		expect([...cache.entries]).toEqual([]);

		cache.set('key', 2);
		cache.dispose();
		vi.advanceTimersByTime(interval);
		expect([...cache.entries]).toHaveLength(1);
	});

	test('inserts 10,000 entries at capacity without scanning for expired entries', () => {
		vi.useRealTimers();
		const limit = 10_000;
		const cache = new MemoryKVCache<number>(Infinity, limit);
		const gc = vi.spyOn(cache, 'gc');
		try {
			for (let i = 0; i < limit; i++) {
				cache.set(String(i), i);
			}

			const start = performance.now();
			for (let i = limit; i < 2 * limit; i++) {
				cache.set(String(i), i);
			}
			expect(performance.now() - start).toBeLessThan(1000);
			expect(gc).not.toHaveBeenCalled();
			expect([...cache.entries]).toHaveLength(limit);
			expect(cache.get('9999')).toBeUndefined();
			expect(cache.get('10000')).toBe(10_000);
		} finally {
			cache.dispose();
		}
	});

	describe('gc()', () => {
		test('removes expired entries', () => {
			const cache = new MemoryKVCache<string>(1000);
			cache.set('a', '1');
			cache.set('b', '2');
			vi.advanceTimersByTime(1001);
			cache.gc();
			expect(cache.get('a')).toBeUndefined();
			expect(cache.get('b')).toBeUndefined();
			cache.dispose();
		});

		test('retains entries that have not yet expired', () => {
			const cache = new MemoryKVCache<string>(2000);
			cache.set('a', '1');
			vi.advanceTimersByTime(1001);
			cache.gc();
			expect(cache.get('a')).toBe('1');
			cache.dispose();
		});

		test('removes an expired entry even after it became the most recently used', () => {
			const cache = new MemoryKVCache<string>(2000, 2);
			cache.set('old', 'oldValue');
			vi.advanceTimersByTime(1000);
			cache.set('new', 'newValue');
			cache.get('old');
			vi.advanceTimersByTime(1000);
			cache.gc();
			expect([...cache.entries].map(([key]) => key)).toEqual(['new']);
			cache.set('third', 'thirdValue');
			cache.set('fourth', 'fourthValue');
			expect(cache.get('new')).toBeUndefined();
			expect(cache.get('third')).toBe('thirdValue');
			expect(cache.get('fourth')).toBe('fourthValue');
			cache.dispose();
		});

		// Regression test for https://github.com/misskey-dev/misskey/issues/15500
		// Updated keys keep their original insertion position in Map. gc() must not
		// assume that entries are ordered from oldest to youngest, otherwise it can
		// stop early at an updated key and leave later, truly-expired keys alive.
		// The key observable symptom is that gc() fails to *remove* the expired entry
		// from the Map — get() has its own expiry check so it returns undefined either
		// way, but the stale entry keeps consuming memory.
		test('correctly expires old entries after a key is updated (issue #15500)', () => {
			const lifetime = 1000;
			const cache = new MemoryKVCache<string>(lifetime);

			// Insert 'a' and 'b' at t=0
			cache.set('a', 'v1');
			cache.set('b', 'v1');

			// Advance time and update 'a'. It stays at position 0 in the Map, so a
			// gc() implementation that stops at the first fresh entry would leave 'b'
			// in the Map even though get() would hide it as expired.
			vi.advanceTimersByTime(500);
			cache.set('a', 'v2'); // refresh 'a'; 'b' is still at t=0

			// 'b' is now expired, 'a' has 400ms left
			vi.advanceTimersByTime(600); // total 1100ms

			cache.gc();

			// Verify the entry is actually removed from the Map, not just hidden by get().
			// get() always checks expiry itself, so it returns undefined even without gc() —
			// the real bug is memory not being freed.
			const entries = [...cache.entries];
			expect(entries.find(([k]) => k === 'b')).toBeUndefined(); // 'b' must be gone from Map
			expect(entries.find(([k]) => k === 'a')?.[1].value).toBe('v2'); // 'a' still in Map
			cache.dispose();
		});

		test('gc does not break when cache is empty', () => {
			const cache = new MemoryKVCache<string>(1000);
			expect(() => cache.gc()).not.toThrow();
			cache.dispose();
		});
	});

	test.each([Infinity, 2])('set does not revisit entries during iteration with limit %s', limit => {
		const cache = new MemoryKVCache<{ id: string }>(1000, limit);
		cache.set('key', { id: 'user-1' });

		let iterations = 0;
		for (const [key, { value }] of cache.entries) {
			iterations++;
			if (value.id === 'user-1') {
				cache.set(key, value);
			}

			expect(iterations).toBeLessThan(3);
		}

		expect(iterations).toBe(1);
		cache.dispose();
	});

	describe('fetch()', () => {
		test('calls fetcher on cache miss', async () => {
			const cache = new MemoryKVCache<string>(1000);
			const fetcher = vi.fn().mockResolvedValue('fetched');
			const result = await cache.fetch('key', fetcher);
			expect(fetcher).toHaveBeenCalledOnce();
			expect(result).toBe('fetched');
			cache.dispose();
		});

		test('does not call fetcher on cache hit', async () => {
			const cache = new MemoryKVCache<string>(1000);
			cache.set('key', 'cached');
			const fetcher = vi.fn().mockResolvedValue('fetched');
			const result = await cache.fetch('key', fetcher);
			expect(fetcher).not.toHaveBeenCalled();
			expect(result).toBe('cached');
			cache.dispose();
		});

		test('respects validator and bypasses cache when validator returns false', async () => {
			const cache = new MemoryKVCache<string>(1000);
			cache.set('key', 'cached');
			const fetcher = vi.fn().mockResolvedValue('fetched');
			const result = await cache.fetch('key', fetcher, () => false);
			expect(fetcher).toHaveBeenCalledOnce();
			expect(result).toBe('fetched');
			cache.dispose();
		});
	});

	describe('fetchMaybe()', () => {
		test('does not cache undefined returned by fetcher', async () => {
			const cache = new MemoryKVCache<string>(1000);
			const fetcher = vi.fn().mockResolvedValue(undefined);
			const result = await cache.fetchMaybe('key', fetcher);
			expect(result).toBeUndefined();
			// A second call should invoke the fetcher again because undefined was not cached
			await cache.fetchMaybe('key', fetcher);
			expect(fetcher).toHaveBeenCalledTimes(2);
			cache.dispose();
		});
	});
});

describe('misc:RedisKVCache', () => {
	test.each([
		{ name: 'default', limit: undefined, capacity: 20_000 },
		{ name: 'custom', limit: 2, capacity: 2 },
	])('applies the $name local capacity and falls back to Redis on eviction', async ({ limit, capacity }) => {
		const store = new Map<string, string>();
		const redis = {
			set: vi.fn((key: string, value: string) => Promise.resolve(store.set(key, value))),
			get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
		};
		const cache = new RedisKVCache<string>(redis as unknown as Redis, 'test', {
			lifetime: Infinity,
			memoryCacheLifetime: Infinity,
			memoryCacheLimit: limit,
			fetcher: vi.fn(),
			toRedisConverter: value => value,
			fromRedisConverter: value => value,
		});
		try {
			const indices = Array.from({ length: capacity + 1 }, (_, index) => index);
			await indices.reduce(
				(previous, index) => previous.then(() => cache.set(String(index), `value-${index}`)),
				Promise.resolve(),
			);

			const memoryCache = cache['memoryCache'];
			assert.ok(memoryCache);
			expect([...memoryCache.entries]).toHaveLength(capacity);
			expect(await cache.get(String(capacity))).toBe(`value-${capacity}`);
			expect(redis.get).not.toHaveBeenCalled();
			expect(await cache.get('0')).toBe('value-0');
			expect(redis.get).toHaveBeenCalledExactlyOnceWith('kvcache:test:0');

			expect(await cache.get('0')).toBe('value-0');
			expect(redis.get).toHaveBeenCalledOnce();
			expect(await cache.get('1')).toBe('value-1');
			expect(redis.get).toHaveBeenLastCalledWith('kvcache:test:1');
		} finally {
			cache.dispose();
		}
	});
});

describe('misc:MemorySingleCache', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('set and get returns the value within lifetime', () => {
		const cache = new MemorySingleCache<string>(1000);
		cache.set('value');
		expect(cache.get()).toBe('value');
	});

	test('get returns undefined after lifetime expires', () => {
		const cache = new MemorySingleCache<string>(1000);
		cache.set('value');
		vi.advanceTimersByTime(1001);
		expect(cache.get()).toBeUndefined();
	});

	test('delete removes the cached value', () => {
		const cache = new MemorySingleCache<string>(1000);
		cache.set('value');
		cache.delete();
		expect(cache.get()).toBeUndefined();
	});

	describe('fetch()', () => {
		test('calls fetcher on cache miss', async () => {
			const cache = new MemorySingleCache<string>(1000);
			const fetcher = vi.fn().mockResolvedValue('fetched');
			const result = await cache.fetch(fetcher);
			expect(fetcher).toHaveBeenCalledOnce();
			expect(result).toBe('fetched');
		});

		test('does not call fetcher on cache hit', async () => {
			const cache = new MemorySingleCache<string>(1000);
			cache.set('cached');
			const fetcher = vi.fn().mockResolvedValue('fetched');
			const result = await cache.fetch(fetcher);
			expect(fetcher).not.toHaveBeenCalled();
			expect(result).toBe('cached');
		});

		test('respects validator and bypasses cache when validator returns false', async () => {
			const cache = new MemorySingleCache<string>(1000);
			cache.set('cached');
			const fetcher = vi.fn().mockResolvedValue('fetched');
			const result = await cache.fetch(fetcher, () => false);
			expect(fetcher).toHaveBeenCalledOnce();
			expect(result).toBe('fetched');
		});
	});
});
