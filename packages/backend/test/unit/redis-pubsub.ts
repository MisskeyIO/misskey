/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { expect, test, vi } from 'vitest';
import { getRedisPubSubMessages } from '@/misc/redis-pubsub.js';
import type { Redis } from 'ioredis';

const span = new AsyncLocalStorage<string>();
vi.mock('@/core/telemetry/telemetry-registry.js', () => ({
	runWithoutActiveSpan: (fn: () => unknown) => span.exit(fn),
}));

test('parses each Redis delivery once for all listeners outside the active span', () => {
	const redis = new EventEmitter() as unknown as Redis;
	const messages = getRedisPubSubMessages(redis);
	const first = vi.fn();
	const second = vi.fn((message: unknown) => ({ message, span: span.getStore() }));
	messages.on('message', first);
	getRedisPubSubMessages(redis).on('message', second);
	const raw = '{"channel":"broadcast","message":{"type":"emojiAdded"}}';
	const parse = vi.spyOn(JSON, 'parse');
	span.run('redis-work', () => {
		redis.emit('message', 'local.example', raw);
		expect(span.getStore()).toBe('redis-work');
	});

	expect(redis.listenerCount('message')).toBe(1);
	expect(parse).toHaveBeenCalledExactlyOnceWith(raw);
	expect(first).toHaveBeenCalledExactlyOnceWith({ channel: 'broadcast', message: { type: 'emojiAdded' } });
	expect(second).toHaveBeenCalledExactlyOnceWith(first.mock.calls[0][0]);
	expect(second.mock.results[0].value).toEqual({ message: first.mock.calls[0][0], span: undefined });
	expect(second.mock.calls[0][0]).toBe(first.mock.calls[0][0]);
});

test('skips malformed payloads and keeps both listeners subscribed', () => {
	const redis = new EventEmitter() as unknown as Redis;
	const messages = getRedisPubSubMessages(redis);
	const first = vi.fn();
	const second = vi.fn();
	messages.on('message', first);
	messages.on('message', second);
	const parse = vi.spyOn(JSON, 'parse');

	for (const raw of ['{bad json', 'null', '{"channel":"broadcast"}']) {
		expect(() => redis.emit('message', 'local.example', raw)).not.toThrow();
	}
	expect(parse).toHaveBeenCalledTimes(3);
	expect(first).not.toHaveBeenCalled();
	expect(second).not.toHaveBeenCalled();

	const raw = '{"channel":"broadcast","message":null}';
	redis.emit('message', 'local.example', raw);
	redis.emit('message', 'local.example', raw);
	expect(parse).toHaveBeenCalledTimes(5);
	expect(first).toHaveBeenCalledTimes(2);
	expect(second).toHaveBeenCalledTimes(2);
});

test('detaches the raw listener when the last subscriber leaves and reattaches on demand', () => {
	const redis = new EventEmitter() as unknown as Redis;
	const messages = getRedisPubSubMessages(redis);
	const first = vi.fn();
	const second = vi.fn();
	const raw = '{"channel":"broadcast","message":null}';
	expect(redis.listenerCount('message')).toBe(0);

	messages.on('message', first);
	messages.on('message', second);
	messages.off('message', first);
	expect(redis.listenerCount('message')).toBe(1);
	redis.emit('message', 'local.example', raw);
	expect(first).not.toHaveBeenCalled();
	expect(second).toHaveBeenCalledOnce();

	messages.off('message', second);
	expect(redis.listenerCount('message')).toBe(0);
	messages.once('message', first);
	expect(redis.listenerCount('message')).toBe(1);
	redis.emit('message', 'local.example', raw);
	expect(first).toHaveBeenCalledOnce();
	expect(redis.listenerCount('message')).toBe(0);
});
