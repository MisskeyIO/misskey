/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import process from 'node:process';
import { Global, Inject, Module } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { MiMeta } from '@/models/Meta.js';
import { DI } from './di-symbols.js';
import { Config, loadConfig } from './config.js';
import { createPostgresDataSource } from './postgres.js';
import { RepositoryModule } from './models/RepositoryModule.js';
import { allSettled } from './misc/promise-tracker.js';
import { createRedisClient } from './misc/redis-client.js';
import { ensureStreamingPubSubSubscribed, getInternalPubSubChannel, getRedisPubSubMessages, type RedisPubSubMessage } from './misc/redis-pubsub.js';
import type { Provider, OnApplicationShutdown } from '@nestjs/common';
import type { API, Client as OpenSearch } from '@opensearch-project/opensearch';

export type OpenSearchProvider = {
	search(params: API.Search_Request): Promise<API.Search_Response>;
};

const $config: Provider = {
	provide: DI.config,
	useValue: loadConfig(),
};

const $db: Provider = {
	provide: DI.db,
	useFactory: async (config) => {
		try {
			const db = createPostgresDataSource(config);
			return await db.initialize();
		} catch (e) {
			console.log(e);
			throw e;
		}
	},
	inject: [DI.config],
};

const $meilisearch: Provider = {
	provide: DI.meilisearch,
	useFactory: async (config: Config) => {
		if (config.fulltextSearch?.provider === 'meilisearch') {
			if (!config.meilisearch) {
				throw new Error('Meilisearch is enabled but no configuration is provided');
			}

			const { Meilisearch } = await import('meilisearch');
			return new Meilisearch({
				host: `${config.meilisearch.ssl ? 'https' : 'http'}://${config.meilisearch.host}:${config.meilisearch.port}`,
				apiKey: config.meilisearch.apiKey,
			});
		} else {
			return null;
		}
	},
	inject: [DI.config],
};

const $opensearch: Provider = {
	provide: DI.opensearch,
	useFactory: (config: Config) => {
		const options = config.opensearch;
		if (config.fulltextSearch?.provider !== 'opensearch' || !options) return null;

		let clientPromise: Promise<OpenSearch> | undefined;
		const createClient = async () => {
			const { Client } = await import('@opensearch-project/opensearch');
			return new Client({
				nodes: {
					url: new URL(`${options.ssl ? 'https' : 'http'}://${options.host}:${options.port}`),
					ssl: {
						rejectUnauthorized: options.rejectUnauthorized,
					},
				},
				auth: (options.user && options.pass) ? {
					username: options.user,
					password: options.pass,
				} : undefined,
				pingTimeout: 30000,
			});
		};

		return {
			async search(params) {
				const client = await (clientPromise ??= createClient().catch(error => {
					clientPromise = undefined;
					throw error;
				}));
				return client.search(params);
			},
			async onApplicationShutdown() {
				const client = await clientPromise?.catch(() => undefined);
				await client?.close();
			},
		} satisfies OpenSearchProvider & OnApplicationShutdown;
	},
	inject: [DI.config],
};

const $redis: Provider = {
	provide: DI.redis,
	useFactory: (config: Config) => {
		const redis = createRedisClient({
			...config.redis,
			reconnectOnError: (err: Error) => {
				if ( err.message.includes('READONLY')
					|| err.message.includes('ETIMEDOUT')
					|| err.message.includes('Command timed out')
				) return 2;
				return 1;
			},
		});
		redis.defineCommand('setIf', {
			numberOfKeys: 1,
			lua: `
				if redis.call('GET', KEYS[1]) == ARGV[1] then
					return redis.call('SET', KEYS[1], ARGV[2])
				else
					return 0
				end
			`,
		});
		redis.defineCommand('unlinkIf', {
			numberOfKeys: 1,
			lua: `
				if redis.call('GET', KEYS[1]) == ARGV[1] then
					return redis.call('UNLINK', KEYS[1])
				else
					return 0
				end
			`,
		});
		return redis;
	},
	inject: [DI.config],
};

const $redisForPub: Provider = {
	provide: DI.redisForPub,
	useFactory: (config: Config) => {
		const redis = createRedisClient({
			...config.redisForPubsub,
			reconnectOnError: (err: Error) => {
				if ( err.message.includes('READONLY')
					|| err.message.includes('ETIMEDOUT')
					|| err.message.includes('Command timed out')
				) return 2;
				return 1;
			},
		});
		return redis;
	},
	inject: [DI.config],
};

const $redisForSub: Provider = {
	provide: DI.redisForSub,
	useFactory: async (config: Config) => {
		const redis = createRedisClient({
			...config.redisForPubsub,
			reconnectOnError: (err: Error) => {
				if ( err.message.includes('READONLY')
					|| err.message.includes('ETIMEDOUT')
					|| err.message.includes('Command timed out')
				) return 2;
				return 1;
			},
		});
		try {
			await redis.subscribe(getInternalPubSubChannel(config.host));
			if (process.env.MK_ONLY_STREAMING === 'true'
				|| (process.env.MK_ONLY_QUEUE !== 'true' && process.env.MK_ONLY_SERVER !== 'true')) {
				await ensureStreamingPubSubSubscribed(redis, config.host);
			}
			return redis;
		} catch (error) {
			redis.disconnect();
			throw error;
		}
	},
	inject: [DI.config],
};

const $redisForTimelines: Provider = {
	provide: DI.redisForTimelines,
	useFactory: (config: Config) => {
		const redis = createRedisClient({
			...config.redisForTimelines,
			reconnectOnError: (err: Error) => {
				if ( err.message.includes('READONLY')
					|| err.message.includes('ETIMEDOUT')
					|| err.message.includes('Command timed out')
				) return 2;
				return 1;
			},
		});
		redis.defineCommand('setIf', {
			numberOfKeys: 1,
			lua: `
				if redis.call('GET', KEYS[1]) == ARGV[1] then
					return redis.call('SET', KEYS[1], ARGV[2])
				else
					return 0
				end
			`,
		});
		redis.defineCommand('unlinkIf', {
			numberOfKeys: 1,
			lua: `
				if redis.call('GET', KEYS[1]) == ARGV[1] then
					return redis.call('UNLINK', KEYS[1])
				else
					return 0
				end
			`,
		});
		return redis;
	},
	inject: [DI.config],
};

const $redisForReactions: Provider = {
	provide: DI.redisForReactions,
	useFactory: (config: Config) => {
		const redis = createRedisClient({
			...config.redisForReactions,
			reconnectOnError: (err: Error) => {
				if ( err.message.includes('READONLY')
					|| err.message.includes('ETIMEDOUT')
					|| err.message.includes('Command timed out')
				) return 2;
				return 1;
			},
		});
		redis.defineCommand('setIf', {
			numberOfKeys: 1,
			lua: `
				if redis.call('GET', KEYS[1]) == ARGV[1] then
					return redis.call('SET', KEYS[1], ARGV[2])
				else
					return 0
				end
			`,
		});
		redis.defineCommand('unlinkIf', {
			numberOfKeys: 1,
			lua: `
				if redis.call('GET', KEYS[1]) == ARGV[1] then
					return redis.call('UNLINK', KEYS[1])
				else
					return 0
				end
			`,
		});
		return redis;
	},
	inject: [DI.config],
};

const $meta: Provider = {
	provide: DI.meta,
	useFactory: async (db: DataSource) => {
		const meta = await db.transaction(async transactionalEntityManager => {
			// 過去のバグでレコードが複数出来てしまっている可能性があるので新しいIDを優先する
			const metas = await transactionalEntityManager.find(MiMeta, {
				order: {
					id: 'DESC',
				},
			});

			const meta = metas.at(0);

			if (meta) {
				return meta;
			} else {
				// metaが空のときfetchMetaが同時に呼ばれるとここが同時に呼ばれてしまうことがあるのでフェイルセーフなupsertを使う
				const saved = await transactionalEntityManager
					.upsert(
						MiMeta,
						{
							id: 'x',
						},
						['id'],
					)
					.then((x) => transactionalEntityManager.findOneByOrFail(MiMeta, x.identifiers[0]));

				return saved;
			}
		});

		return meta;
	},
	inject: [DI.db],
};

@Global()
@Module({
	imports: [RepositoryModule],
	providers: [$config, $db, $meta, $meilisearch, $opensearch, $redis, $redisForPub, $redisForSub, $redisForTimelines, $redisForReactions],
	exports: [$config, $db, $meta, $meilisearch, $opensearch, $redis, $redisForPub, $redisForSub, $redisForTimelines, $redisForReactions, RepositoryModule],
})
export class GlobalModule implements OnApplicationShutdown {
	constructor(
		@Inject(DI.db) private db: DataSource,
		@Inject(DI.meta) private meta: MiMeta,
		@Inject(DI.redis) private redisClient: Redis.Redis,
		@Inject(DI.redisForPub) private redisForPub: Redis.Redis,
		@Inject(DI.redisForSub) private redisForSub: Redis.Redis,
		@Inject(DI.redisForTimelines) private redisForTimelines: Redis.Redis,
		@Inject(DI.redisForReactions) private redisForReactions: Redis.Redis,
	) {
		getRedisPubSubMessages(this.redisForSub).on('message', this.onMetaMessage);
	}

	private readonly onMetaMessage = (obj: RedisPubSubMessage): void => {
		if (obj.channel !== 'internal' || obj.message.type !== 'metaUpdated') return;
		Object.assign(this.meta, obj.message.body.after);
		this.meta.rootUser = null; // joinなカラムは通常取ってこないので
	};

	public async dispose(): Promise<void> {
		getRedisPubSubMessages(this.redisForSub).off('message', this.onMetaMessage);
		// Wait for all potential DB queries
		await allSettled();
		// And then disconnect from DB
		await Promise.all([
			this.db.destroy(),
			this.redisClient.disconnect(),
			this.redisForPub.disconnect(),
			this.redisForSub.disconnect(),
			this.redisForTimelines.disconnect(),
			this.redisForReactions.disconnect(),
		]);
	}

	async onApplicationShutdown(signal?: string): Promise<void> {
		await this.dispose();
		if (signal == null) return;
		process.emitWarning('Misskey is shutting down', {
			code: 'MISSKEY_SHUTDOWN',
			detail: `Application received ${signal} signal`,
		});
	}
}
