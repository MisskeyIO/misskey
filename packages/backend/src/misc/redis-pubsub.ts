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
type ChannelInterest = (channel: string) => boolean;
const streamingInterests = new WeakMap<Redis, { host: string; predicates: Set<ChannelInterest> }>();
const streamingPrefix = /^\{"channel":"([A-Za-z0-9:_-]{1,128})","message":/;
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

// Consumers of streaming events register their interests; other bus consumers handle internal events.
export function registerStreamingPubSubInterest(redis: Redis, host: string, hasListener: ChannelInterest): () => void {
	let interests = streamingInterests.get(redis);
	if (!interests) {
		interests = { host, predicates: new Set() };
		streamingInterests.set(redis, interests);
	}
	const { predicates } = interests;
	predicates.add(hasListener);
	return () => {
		if (predicates.delete(hasListener) && predicates.size === 0) streamingInterests.delete(redis);
	};
}

export function getRedisPubSubMessages(redis: Redis): RedisMessages {
	const existing = redisMessages.get(redis);
	if (existing) return existing;

	const messages = new EventEmitter<{ message: [RedisPubSubMessage] }>().setMaxListeners(32);
	redisMessages.set(redis, messages);
	const rawHandler = (topic: string, data: string) => {
		const interests = streamingInterests.get(redis);
		if (interests?.host === topic) {
			const prefix = streamingPrefix.exec(data);
			if (prefix && prefix[1] !== 'internal' && prefix[1] !== 'broadcast') {
				const [, channel] = prefix;
				let interested = false;
				for (const hasListener of interests.predicates) {
					if (!hasListener(channel)) continue;
					interested = true;
					break;
				}
				// JSON.parse uses the last occurrence of a key. A later literal or escaped
				// channel key can change routing, so leave those envelopes to JSON.parse.
				if (!interested && !data.includes('"channel"', prefix[0].length) && !data.includes('\\u', prefix[0].length)) return;
			}
		}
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
