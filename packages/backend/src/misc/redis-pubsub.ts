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
const streamingSubscriptions = new WeakMap<Redis, Promise<void>>();
const redisMessages = new WeakMap<Redis, RedisMessages>();
const logger = new Logger('redis-pubsub');

export function getInternalPubSubChannel(host: string): string {
	return `${host}:internal`;
}

// Each subscriber serves one Misskey host. ioredis restores its subscription on reconnect.
export function ensureStreamingPubSubSubscribed(redis: Redis, host: string): Promise<void> {
	const existing = streamingSubscriptions.get(redis);
	if (existing) return existing;

	const subscription = redis.subscribe(host).then(() => {}, error => {
		streamingSubscriptions.delete(redis);
		throw error;
	});
	streamingSubscriptions.set(redis, subscription);
	return subscription;
}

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
