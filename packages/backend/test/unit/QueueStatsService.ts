/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueueStatsService } from '@/daemons/QueueStatsService.js';
import { QueueStatsChannel } from '@/server/api/stream/channels/queue-stats.js';
import type { LoggerService } from '@/core/LoggerService.js';
import type { QueueService } from '@/core/QueueService.js';
import type MainStreamConnection from '@/server/api/stream/Connection.js';

const deliverCounts = { active: 1, waiting: 2, delayed: 3 };
const inboxCounts = { active: 4, waiting: 5, delayed: 6 };
const stats = {
	deliver: { activeSincePrevTick: 0, ...deliverCounts },
	inbox: { activeSincePrevTick: 0, ...inboxCounts },
};
const interval = 30_000;

describe('QueueStatsService', () => {
	const deliver = vi.fn(async () => deliverCounts);
	const inbox = vi.fn(async () => inboxCounts);
	const logError = vi.fn();
	let service: QueueStatsService;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		service = new QueueStatsService({
			deliverQueue: { getJobCounts: deliver },
			inboxQueue: { getJobCounts: inbox },
		} as unknown as QueueService, {
			getLogger: () => ({ error: logError }),
		} as unknown as LoggerService);
	});

	afterEach(() => {
		service.onApplicationShutdown();
		vi.useRealTimers();
	});

	test('polls immediately on first subscribe and stops after last unsubscribe', async () => {
		await vi.advanceTimersByTimeAsync(interval);
		expect(deliver).not.toHaveBeenCalled();

		const first = vi.fn();
		service.subscribe(first);
		expect(deliver).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(0);
		expect(first).toHaveBeenCalledExactlyOnceWith(stats);

		const second = vi.fn();
		service.subscribe(second);
		expect(second).toHaveBeenCalledExactlyOnceWith(stats);
		expect(deliver).toHaveBeenCalledOnce();

		service.unsubscribe(first);
		await vi.advanceTimersByTimeAsync(interval);
		expect(first).toHaveBeenCalledOnce();
		expect(second).toHaveBeenCalledTimes(2);
		expect(deliver).toHaveBeenCalledTimes(2);

		service.unsubscribe(second);
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(interval);
		expect(deliver).toHaveBeenCalledTimes(2);

		service.subscribe(first);
		await vi.advanceTimersByTimeAsync(0);
		expect(deliver).toHaveBeenCalledTimes(3);
		expect(first).toHaveBeenCalledTimes(2);
	});

	test('skips overlapping ticks and reuses the pending poll after resubscribe', async () => {
		const pending = Promise.withResolvers<typeof deliverCounts>();
		deliver.mockReturnValueOnce(pending.promise);
		const first = vi.fn();
		service.subscribe(first);
		await vi.advanceTimersByTimeAsync(2 * interval);
		expect(deliver).toHaveBeenCalledOnce();
		expect(inbox).not.toHaveBeenCalled();

		service.unsubscribe(first);
		const second = vi.fn();
		service.subscribe(second);
		pending.resolve(deliverCounts);
		await vi.advanceTimersByTimeAsync(0);
		expect(deliver).toHaveBeenCalledOnce();
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledExactlyOnceWith(stats);

		await vi.advanceTimersByTimeAsync(interval);
		expect(deliver).toHaveBeenCalledTimes(2);
	});

	test('logs Redis errors and recovers on the next tick', async () => {
		const error = new Error('Redis unavailable');
		deliver.mockRejectedValueOnce(error);
		const handler = vi.fn();
		service.subscribe(handler);
		await vi.advanceTimersByTimeAsync(0);
		expect(logError).toHaveBeenCalledExactlyOnceWith(error);
		expect(handler).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(interval);
		expect(handler).toHaveBeenCalledExactlyOnceWith(stats);
	});

	test('streams initial stats and immediately returns an empty stats log', async () => {
		const sendMessageToWs = vi.fn();
		const connection = { sendMessageToWs } as unknown as MainStreamConnection;
		const id = 'queue-stats';
		const channel = new QueueStatsChannel({ id, connection }, service);

		channel.init();
		channel.onMessage('requestLog', { id: 'log', length: 10 });
		expect(sendMessageToWs).toHaveBeenCalledExactlyOnceWith('channel', { id, type: 'statsLog', body: [] });

		await vi.advanceTimersByTimeAsync(0);
		expect(sendMessageToWs).toHaveBeenLastCalledWith('channel', { id, type: 'stats', body: stats });
		channel.dispose();
		await vi.advanceTimersByTimeAsync(interval);
		expect(sendMessageToWs).toHaveBeenCalledTimes(2);
	});
});
