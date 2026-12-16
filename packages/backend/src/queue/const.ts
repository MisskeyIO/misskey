/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { MetricsTime } from 'bullmq';
import { withDetachedRedisConnector } from '@/misc/redis-client.js';
import type { RedisOptionsSource } from '@/config.js';
import type * as Bull from 'bullmq';

export const QUEUE = {
	DELIVER: 'deliver',
	INBOX: 'inbox',
	SYSTEM: 'system',
	ENDED_POLL_NOTIFICATION: 'endedPollNotification',
	POST_SCHEDULED_NOTE: 'postScheduledNote',
	DB: 'db',
	RELATIONSHIP: 'relationship',
	OBJECT_STORAGE: 'objectStorage',
	USER_WEBHOOK_DELIVER: 'userWebhookDeliver',
	SYSTEM_WEBHOOK_DELIVER: 'systemWebhookDeliver',
};

export function formatQueueName(config: RedisOptionsSource, queueName: typeof QUEUE[keyof typeof QUEUE]): string {
	return typeof config.queueNameSuffix === 'string' ? `${queueName}-${config.queueNameSuffix}` : queueName;
}

function reconnectOnError(err: Error): 1 | 2 {
	if (err.message.includes('READONLY')
		|| err.message.includes('ETIMEDOUT')
		|| err.message.includes('Command timed out')) return 2;
	return 1;
}

export function baseQueueOptions(config: RedisOptionsSource, queueOptions: Partial<Bull.QueueOptions>, queueName: typeof QUEUE[keyof typeof QUEUE]): Bull.QueueOptions & { connection: Bull.RedisOptions } {
	const name = formatQueueName(config, queueName);
	// These fields are used by Misskey to construct queue names and Redis options.
	const { prefix, queueNameSuffix, pass, password = pass, ...redisOptions } = config;
	return {
		...queueOptions,
		connection: withDetachedRedisConnector({
			...redisOptions,
			password,
			maxRetriesPerRequest: null,
			keyPrefix: undefined,
			reconnectOnError,
		}),
		prefix: prefix ? `{${prefix}:queue:${name}}` : `{queue:${name}}`,
	};
}

export function baseWorkerOptions(config: RedisOptionsSource, workerOptions: Partial<Bull.WorkerOptions>, queueName: typeof QUEUE[keyof typeof QUEUE]): Bull.WorkerOptions {
	return {
		...baseQueueOptions(config, workerOptions, queueName),
		metrics: {
			maxDataPoints: MetricsTime.ONE_WEEK,
		},
	};
}
