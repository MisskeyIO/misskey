/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { runWithoutActiveSpan } from '@/core/telemetry/telemetry-registry.js';
import Logger from '@/logger.js';
import type { GlobalEvents } from '@/core/GlobalEventService.js';
import type { Redis } from 'ioredis';

export type RedisPubSubMessage = {
	[K in keyof GlobalEvents]: { channel: GlobalEvents[K]['name']; message: GlobalEvents[K]['payload'] };
}[keyof GlobalEvents];

type RedisMessages = EventEmitter<{ message: [RedisPubSubMessage] }>;
const redisMessages = new WeakMap<Redis, RedisMessages>();
const logger = new Logger('redis-pubsub');

export function getRedisPubSubMessages(redis: Redis): RedisMessages {
	const existing = redisMessages.get(redis);
	if (existing) return existing;

	const messages = new EventEmitter<{ message: [RedisPubSubMessage] }>().setMaxListeners(32);
	redisMessages.set(redis, messages);
	const rawHandler = (_channel: string, data: string) => {
		runWithoutActiveSpan(() => {
			let parsed: RedisPubSubMessage | null;
			try {
				parsed = JSON.parse(data);
			} catch {
				logger.warn('Ignoring malformed Redis Pub/Sub JSON');
				return;
			}
			if (typeof parsed?.channel !== 'string' || !Object.hasOwn(parsed, 'message')) return;
			messages.emit('message', parsed);
		});
	};
	messages.on('newListener', event => {
		if (event === 'message' && messages.listenerCount('message') === 0) redis.on('message', rawHandler);
	});
	messages.on('removeListener', event => {
		if (event === 'message' && messages.listenerCount('message') === 0) redis.off('message', rawHandler);
	});
	return messages;
}
