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

function boundedTimeout(value: unknown): number {
	const configured = Number(value);
	return Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, timeoutMs) : timeoutMs;
}

export async function runCleanupFollowNotifications(options: CleanupOptions, signal: AbortSignal) {
	let stage = 'loading the configuration';
	const connectionLost = new AbortController();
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
			...config.db.extra,
			connectionTimeoutMillis: boundedTimeout(config.db.extra?.connectionTimeoutMillis),
			statement_timeout: boundedTimeout(config.db.extra?.statement_timeout),
			query_timeout: boundedTimeout(config.db.extra?.query_timeout),
		});
		// Losing the database connection also loses any row lock held during apply.
		let applying = false;
		const onConnectionLost = () => {
			if (applying && options.backupPath) {
				connectionLost.abort(new CleanupFollowNotificationsError('Primary connection lost during apply. Redis updates may have completed. Keep the backup and recheck follow counts, pending notifications and PV exclusion before retrying.'));
			} else {
				connectionLost.abort();
			}
		};
		client.on('error', onConnectionLost);
		client.on('end', onConnectionLost);

		const disconnected = Promise.withResolvers<void>();
		const forceDisconnect = () => {
			client.connection.stream.destroy();
			disconnected.resolve();
		};
		using _abortDatabase = addAbortListener(signal, () => {
			// Let an in-flight Redis mutation finish before releasing its database lock.
			if (!applying) forceDisconnect();
		});

		let redis: Redis | undefined;
		const disconnectRedis = () => {
			const connection = redis;
			redis = undefined;
			connection?.disconnect();
		};
		let summary: Awaited<ReturnType<typeof cleanupFollowNotifications>>;
		let closeResults: PromiseSettledResult<unknown>[];
		try {
			await Promise.race([client.connect(), disconnected.promise]);
			signal.throwIfAborted();

			stage = 'connecting to the notification Redis';
			const notifications = createRedisClient({
				...config.redis,
				lazyConnect: true,
				connectTimeout: config.redis.connectTimeout ?? timeoutMs,
				commandTimeout: boundedTimeout(config.redis.commandTimeout),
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
			applying = true;
			summary = await cleanupFollowNotifications(notifications, {
				createQueryRunner: () => ({
					query: async (sql, parameters) => (await client.query(sql, parameters)).rows,
					startTransaction: async () => { await client.query('BEGIN ISOLATION LEVEL READ COMMITTED'); },
					commitTransaction: async () => { await client.query('COMMIT'); },
					rollbackTransaction: async () => { await client.query('ROLLBACK'); },
					// This command owns the single connection until its finalizer runs.
					release: async () => {},
				}),
			}, options, AbortSignal.any([signal, connectionLost.signal]));
			connectionLost.signal.throwIfAborted();
		} finally {
			applying = false;
			// pg waits for the peer to close its socket after sending Terminate.
			const deadline = setTimeout(forceDisconnect, timeoutMs);
			try {
				closeResults = await Promise.allSettled([
					Promise.resolve().then(disconnectRedis),
					Promise.resolve().then(() => Promise.race([client.end(), disconnected.promise])),
				]);
			} finally {
				clearTimeout(deadline);
			}
		}
		stage = 'closing the cleanup connections';
		const failure = closeResults.find(result => result.status === 'rejected');
		if (failure) throw failure.reason;
		return summary;
	} catch (error) {
		if (connectionLost.signal.reason instanceof CleanupFollowNotificationsError) throw connectionLost.signal.reason;
		if (error instanceof CleanupFollowNotificationsError || signal.aborted) throw error;
		throw new CleanupFollowNotificationsError(`Follow notification cleanup failed while ${stage}.`);
	}
}
