/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Redis from 'ioredis';
import { bindThis } from '@/decorators.js';

export class RedisKVCache<T> {
	private readonly lifetime: number;
	private readonly memoryCache: MemoryKVCache<T> | null;
	private readonly fetcher: (key: string) => Promise<T>;
	private readonly toRedisConverter: (value: T) => string;
	private readonly fromRedisConverter: (value: string) => T | undefined;

	constructor(
		private redisClient: Redis.Redis,
		private name: string,
		opts: {
			lifetime: RedisKVCache<T>['lifetime'];
			memoryCacheLifetime: number;
			memoryCacheLimit?: number; // 0 disables the in-process cache
			fetcher: RedisKVCache<T>['fetcher'];
			toRedisConverter: RedisKVCache<T>['toRedisConverter'];
			fromRedisConverter: RedisKVCache<T>['fromRedisConverter'];
		},
	) {
		this.lifetime = opts.lifetime;
		const memoryCacheLimit = opts.memoryCacheLimit ?? 20_000;
		if (!Number.isInteger(memoryCacheLimit) || memoryCacheLimit < 0) {
			throw new Error('memoryCacheLimit must be a non-negative integer');
		}
		this.memoryCache = memoryCacheLimit === 0 ? null : new MemoryKVCache(opts.memoryCacheLifetime, memoryCacheLimit);
		this.fetcher = opts.fetcher;
		this.toRedisConverter = opts.toRedisConverter;
		this.fromRedisConverter = opts.fromRedisConverter;
	}

	@bindThis
	public async set(key: string, value: T): Promise<void> {
		this.memoryCache?.set(key, value);
		if (this.lifetime === Infinity) {
			await this.redisClient.set(
				`kvcache:${this.name}:${key}`,
				this.toRedisConverter(value),
			);
		} else {
			await this.redisClient.set(
				`kvcache:${this.name}:${key}`,
				this.toRedisConverter(value),
				'EX', Math.round(this.lifetime / 1000),
			);
		}
	}

	@bindThis
	public async get(key: string): Promise<T | undefined> {
		const memoryCached = this.memoryCache?.get(key);
		if (memoryCached !== undefined) return memoryCached;

		const cached = await this.redisClient.get(`kvcache:${this.name}:${key}`);
		if (cached == null) return undefined;

		const value = this.fromRedisConverter(cached);
		if (value !== undefined) {
			this.memoryCache?.set(key, value);
		}

		return value;
	}

	/**
	 * Read cached values, retaining an undefined entry for each miss.
	 */
	@bindThis
	public async getMany(keys: string[]): Promise<Map<string, T | undefined>> {
		const result = new Map<string, T | undefined>();
		const missingKeys: string[] = [];
		for (const key of new Set(keys)) {
			const value = this.memoryCache?.get(key);
			result.set(key, value);
			if (value === undefined) missingKeys.push(key);
		}
		if (missingKeys.length === 0) return result;

		const cached = await this.redisClient.mget(missingKeys.map(key => `kvcache:${this.name}:${key}`));
		for (const [index, key] of missingKeys.entries()) {
			const raw = cached[index];
			if (raw == null) continue;

			const value = this.fromRedisConverter(raw);
			if (value !== undefined) {
				this.memoryCache?.set(key, value);
				result.set(key, value);
			}
		}
		return result;
	}

	@bindThis
	public async delete(key: string): Promise<void> {
		this.memoryCache?.delete(key);
		await this.redisClient.del(`kvcache:${this.name}:${key}`);
	}

	/**
	 * キャッシュがあればそれを返し、無ければfetcherを呼び出して結果をキャッシュ&返します
	 * This awaits the call to Redis to ensure that the write succeeded, which is important for a few reasons:
	 *   * Other code uses this to synchronize changes between worker processes. A failed write can internally de-sync the cluster.
	 *   * Without an `await`, consecutive calls could race. An unlucky race could result in the older write overwriting the newer value.
	 *   * Not awaiting here makes the entire cache non-consistent. The prevents many possible uses.
	 */
	@bindThis
	public async fetch(key: string): Promise<T> {
		const cachedValue = await this.get(key);
		if (cachedValue !== undefined) {
			// Cache HIT
			return cachedValue;
		}

		// Cache MISS
		const value = await this.fetcher(key);
		await this.set(key, value);
		return value;
	}

	@bindThis
	public async refresh(key: string) {
		const value = await this.fetcher(key);
		await this.set(key, value);

		// TODO: イベント発行して他プロセスのメモリキャッシュも更新できるようにする
	}

	@bindThis
	public gc() {
		this.memoryCache?.gc();
	}

	@bindThis
	public dispose() {
		this.memoryCache?.dispose();
	}
}

export class RedisSingleCache<T> {
	private readonly lifetime: number;
	private readonly memoryCache: MemorySingleCache<T>;
	private readonly fetcher: () => Promise<T>;
	private readonly toRedisConverter: (value: T) => string;
	private readonly fromRedisConverter: (value: string) => T | undefined;

	constructor(
		private redisClient: Redis.Redis,
		private name: string,
		opts: {
			lifetime: number;
			memoryCacheLifetime: number;
			fetcher: RedisSingleCache<T>['fetcher'];
			toRedisConverter: RedisSingleCache<T>['toRedisConverter'];
			fromRedisConverter: RedisSingleCache<T>['fromRedisConverter'];
		},
	) {
		this.lifetime = opts.lifetime;
		this.memoryCache = new MemorySingleCache(opts.memoryCacheLifetime);
		this.fetcher = opts.fetcher;
		this.toRedisConverter = opts.toRedisConverter;
		this.fromRedisConverter = opts.fromRedisConverter;
	}

	@bindThis
	public async set(value: T): Promise<void> {
		this.memoryCache.set(value);
		if (this.lifetime === Infinity) {
			await this.redisClient.set(
				`singlecache:${this.name}`,
				this.toRedisConverter(value),
			);
		} else {
			await this.redisClient.set(
				`singlecache:${this.name}`,
				this.toRedisConverter(value),
				'EX', Math.round(this.lifetime / 1000),
			);
		}
	}

	@bindThis
	public async get(): Promise<T | undefined> {
		const memoryCached = this.memoryCache.get();
		if (memoryCached !== undefined) return memoryCached;

		const cached = await this.redisClient.get(`singlecache:${this.name}`);
		if (cached == null) return undefined;

		const value = this.fromRedisConverter(cached);
		if (value !== undefined) {
			this.memoryCache.set(value);
		}

		return value;
	}

	@bindThis
	public async delete(): Promise<void> {
		this.memoryCache.delete();
		await this.redisClient.del(`singlecache:${this.name}`);
	}

	/**
	 * キャッシュがあればそれを返し、無ければfetcherを呼び出して結果をキャッシュ&返します
	 * This awaits the call to Redis to ensure that the write succeeded, which is important for a few reasons:
	 *   * Other code uses this to synchronize changes between worker processes. A failed write can internally de-sync the cluster.
	 *   * Without an `await`, consecutive calls could race. An unlucky race could result in the older write overwriting the newer value.
	 *   * Not awaiting here makes the entire cache non-consistent. The prevents many possible uses.
	 */
	@bindThis
	public async fetch(): Promise<T> {
		const cachedValue = await this.get();
		if (cachedValue !== undefined) {
			// Cache HIT
			return cachedValue;
		}

		// Cache MISS
		const value = await this.fetcher();
		await this.set(value);
		return value;
	}

	@bindThis
	public async refresh() {
		const value = await this.fetcher();
		await this.set(value);

		// TODO: イベント発行して他プロセスのメモリキャッシュも更新できるようにする
	}
}

type MemoryKVCacheEntry<T> = {
	key: string;
	data: { date: number; value: T; };
	older?: MemoryKVCacheEntry<T>;
	newer?: MemoryKVCacheEntry<T>;
};

export class MemoryKVCache<T> {
	private readonly cache = new Map<string, MemoryKVCacheEntry<T>>();
	private readonly gcIntervalHandle: ReturnType<typeof setInterval>;
	// Store the LRU order separately: a fresh Map iterator can scan deleted slots.
	private oldest?: MemoryKVCacheEntry<T>;
	private newest?: MemoryKVCacheEntry<T>;

	constructor(
		private readonly lifetime: number,
		private readonly limit = Infinity,
	) {
		if (Number.isNaN(limit) || limit <= 0) {
			throw new Error('Limit must be greater than 0');
		}

		this.gcIntervalHandle = setInterval(() => this.gc(), 1000 * 60 * 3); // 3m
		this.gcIntervalHandle.unref();
	}

	private unlink(entry: MemoryKVCacheEntry<T>): void {
		if (entry.older) {
			entry.older.newer = entry.newer;
		} else {
			this.oldest = entry.newer;
		}

		if (entry.newer) {
			entry.newer.older = entry.older;
		} else {
			this.newest = entry.older;
		}

		entry.older = undefined;
		entry.newer = undefined;
	}

	private append(entry: MemoryKVCacheEntry<T>): void {
		entry.older = this.newest;
		entry.newer = undefined;
		if (this.newest) {
			this.newest.newer = entry;
		} else {
			this.oldest = entry;
		}
		this.newest = entry;
	}

	@bindThis
	/**
	 * Mapにキャッシュをセットします
	 * これを直接呼び出すべきではない。InternalEventなどで変更を全てのプロセス/マシンに通知するべき
	 */
	public set(key: string, value: T): void {
		const data = { date: Date.now(), value };
		const existing = this.cache.get(key);
		if (existing) {
			existing.data = data;
			if (this.limit !== Infinity && this.newest !== existing) {
				this.unlink(existing);
				this.append(existing);
			}
			return;
		}

		const entry: MemoryKVCacheEntry<T> = { key, data };
		if (this.limit !== Infinity) {
			if (this.cache.size >= this.limit && this.oldest) {
				this.delete(this.oldest.key);
			}
			this.append(entry);
		}
		this.cache.set(key, entry);
	}

	@bindThis
	public get(key: string): T | undefined {
		const entry = this.cache.get(key);
		if (entry == null) return undefined;
		if ((Date.now() - entry.data.date) > this.lifetime) {
			this.delete(key);
			return undefined;
		}
		if (this.limit !== Infinity && this.newest !== entry) {
			this.unlink(entry);
			this.append(entry);
		}
		return entry.data.value;
	}

	@bindThis
	public delete(key: string): void {
		const entry = this.cache.get(key);
		if (entry == null) return;
		if (this.limit !== Infinity) this.unlink(entry);
		this.cache.delete(key);
	}

	/**
	 * キャッシュがあればそれを返し、無ければfetcherを呼び出して結果をキャッシュ&返します
	 * optional: キャッシュが存在してもvalidatorでfalseを返すとキャッシュ無効扱いにします
	 */
	@bindThis
	public async fetch(key: string, fetcher: () => Promise<T>, validator?: (cachedValue: T) => boolean): Promise<T> {
		const cachedValue = this.get(key);
		if (cachedValue !== undefined) {
			if (validator) {
				if (validator(cachedValue)) {
					// Cache HIT
					return cachedValue;
				}
			} else {
				// Cache HIT
				return cachedValue;
			}
		}

		// Cache MISS
		const value = await fetcher();
		this.set(key, value);
		return value;
	}

	/**
	 * キャッシュがあればそれを返し、無ければfetcherを呼び出して結果をキャッシュ&返します
	 * optional: キャッシュが存在してもvalidatorでfalseを返すとキャッシュ無効扱いにします
	 */
	@bindThis
	public async fetchMaybe(key: string, fetcher: () => Promise<T | undefined>, validator?: (cachedValue: T) => boolean): Promise<T | undefined> {
		const cachedValue = this.get(key);
		if (cachedValue !== undefined) {
			if (validator) {
				if (validator(cachedValue)) {
					// Cache HIT
					return cachedValue;
				}
			} else {
				// Cache HIT
				return cachedValue;
			}
		}

		// Cache MISS
		const value = await fetcher();
		if (value !== undefined) {
			this.set(key, value);
		}
		return value;
	}

	@bindThis
	public gc(): void {
		const now = Date.now();

		for (const [key, { data }] of this.cache) {
			const age = now - data.date;
			if (age >= this.lifetime) this.delete(key);
		}
	}

	@bindThis
	public dispose(): void {
		clearInterval(this.gcIntervalHandle);
	}

	public get entries() {
		return this.cache.values().map(({ key, data }) => [key, data] as const);
	}
}

export class MemorySingleCache<T> {
	private cachedAt: number | null = null;
	private value: T | undefined;

	constructor(
		private lifetime: number,
	) {}

	@bindThis
	public set(value: T): void {
		this.cachedAt = Date.now();
		this.value = value;
	}

	@bindThis
	public get(): T | undefined {
		if (this.cachedAt == null) return undefined;
		if ((Date.now() - this.cachedAt) > this.lifetime) {
			this.value = undefined;
			this.cachedAt = null;
			return undefined;
		}
		return this.value;
	}

	@bindThis
	public delete() {
		this.value = undefined;
		this.cachedAt = null;
	}

	/**
	 * キャッシュがあればそれを返し、無ければfetcherを呼び出して結果をキャッシュ&返します
	 * optional: キャッシュが存在してもvalidatorでfalseを返すとキャッシュ無効扱いにします
	 */
	@bindThis
	public async fetch(fetcher: () => Promise<T>, validator?: (cachedValue: T) => boolean): Promise<T> {
		const cachedValue = this.get();
		if (cachedValue !== undefined) {
			if (validator) {
				if (validator(cachedValue)) {
					// Cache HIT
					return cachedValue;
				}
			} else {
				// Cache HIT
				return cachedValue;
			}
		}

		// Cache MISS
		const value = await fetcher();
		this.set(value);
		return value;
	}

	/**
	 * キャッシュがあればそれを返し、無ければfetcherを呼び出して結果をキャッシュ&返します
	 * optional: キャッシュが存在してもvalidatorでfalseを返すとキャッシュ無効扱いにします
	 */
	@bindThis
	public async fetchMaybe(fetcher: () => Promise<T | undefined>, validator?: (cachedValue: T) => boolean): Promise<T | undefined> {
		const cachedValue = this.get();
		if (cachedValue !== undefined) {
			if (validator) {
				if (validator(cachedValue)) {
					// Cache HIT
					return cachedValue;
				}
			} else {
				// Cache HIT
				return cachedValue;
			}
		}

		// Cache MISS
		const value = await fetcher();
		if (value !== undefined) {
			this.set(value);
		}
		return value;
	}
}
