/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { addAbortListener } from 'node:events';
import pg from 'pg';
import { loadConfig } from '@/config.js';
import { createRedisClient } from '@/misc/redis-client.js';
import { CleanupFollowNotificationsError, cleanupFollowNotifications } from './cleanup-follow-notifications.js';
import type { CleanupOptions } from './cleanup-follow-notifications.js';
import type { Redis } from 'ioredis';

const timeoutMs = 10_000;

export async function runCleanupFollowNotifications(options: CleanupOptions, signal: AbortSignal) {
	let stage = 'loading the configuration';
	try {
		signal.throwIfAborted();
		const config = loadConfig();

		stage = 'connecting to the database primary';
		const client = new pg.Client({
			host: config.db.host,
			port: config.db.port,
			user: config.db.user,
			password: config.db.pass,
			database: config.db.db,
			connectionTimeoutMillis: timeoutMs,
			statement_timeout: timeoutMs,
			query_timeout: timeoutMs,
			...config.db.extra,
		});
		// Idle connection errors can contain server details. Queries report their own failures.
		client.on('error', () => {});

		let redis: Redis | undefined;
		const disconnectRedis = () => {
			const connection = redis;
			redis = undefined;
			connection?.disconnect();
		};
		let summary: Awaited<ReturnType<typeof cleanupFollowNotifications>>;
		let closeResults: PromiseSettledResult<unknown>[];
		try {
			await client.connect();
			signal.throwIfAborted();

			stage = 'connecting to the notification Redis';
			const notifications = createRedisClient({
				...config.redis,
				lazyConnect: true,
				connectTimeout: config.redis.connectTimeout ?? timeoutMs,
				commandTimeout: config.redis.commandTimeout ?? timeoutMs,
				sentinelCommandTimeout: config.redis.sentinelCommandTimeout ?? timeoutMs,
				retryStrategy: () => null,
				sentinelRetryStrategy: () => null,
				failoverDetector: false,
				disableClientInfo: true,
			});
			redis = notifications;
			notifications.on('error', () => {});
			{
				using _abortConnection = addAbortListener(signal, disconnectRedis);
				await notifications.connect();
				signal.throwIfAborted();
			}

			stage = 'running the cleanup command';
			summary = await cleanupFollowNotifications(notifications, {
				createQueryRunner: () => ({
					query: async (sql, parameters) => (await client.query(sql, parameters)).rows,
					// This command owns the single connection until its finalizer runs.
					release: async () => {},
				}),
			}, options, signal);
		} finally {
			closeResults = await Promise.allSettled([
				Promise.resolve().then(disconnectRedis),
				Promise.resolve().then(() => client.end()),
			]);
		}
		stage = 'closing the cleanup connections';
		const failure = closeResults.find(result => result.status === 'rejected');
		if (failure) throw failure.reason;
		return summary;
	} catch (error) {
		if (error instanceof CleanupFollowNotificationsError || signal.aborted) throw error;
		throw new CleanupFollowNotificationsError(`Follow notification cleanup failed while ${stage}.`);
	}
}
