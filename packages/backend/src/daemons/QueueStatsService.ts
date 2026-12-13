/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { LoggerService } from '@/core/LoggerService.js';
import { QueueService } from '@/core/QueueService.js';
import { bindThis } from '@/decorators.js';
import type { OnApplicationShutdown } from '@nestjs/common';

const interval = 30_000;

type QueueCounts = {
	activeSincePrevTick: number;
	active: number;
	waiting: number;
	delayed: number;
};
type QueueStats = { deliver: QueueCounts; inbox: QueueCounts };
type StatsHandler = (stats: QueueStats) => void;

@Injectable()
export class QueueStatsService implements OnApplicationShutdown {
	private readonly logger;
	private readonly subscribers = new Set<StatsHandler>();
	private intervalId?: NodeJS.Timeout;
	private polling = false;
	private latest?: QueueStats;

	constructor(
		private queueService: QueueService,
		loggerService: LoggerService,
	) {
		this.logger = loggerService.getLogger('queue-stats');
	}

	public subscribe(handler: StatsHandler): void {
		if (this.subscribers.has(handler)) return;
		this.subscribers.add(handler);

		if (this.subscribers.size === 1) {
			this.intervalId = setInterval(this.poll, interval);
			this.intervalId.unref();
			void this.poll();
		} else if (this.latest) {
			handler(this.latest);
		}
	}

	public unsubscribe(handler: StatsHandler): void {
		if (this.subscribers.delete(handler) && this.subscribers.size === 0) {
			this.onApplicationShutdown();
		}
	}

	@bindThis
	private async poll(): Promise<void> {
		if (this.polling || this.subscribers.size === 0) return;
		this.polling = true;
		try {
			const deliver = await this.queueService.deliverQueue.getJobCounts();
			if (this.subscribers.size === 0) return;
			const inbox = await this.queueService.inboxQueue.getJobCounts();
			if (this.subscribers.size === 0) return;

			const stats = {
				deliver: { activeSincePrevTick: 0, active: deliver.active, waiting: deliver.waiting, delayed: deliver.delayed },
				inbox: { activeSincePrevTick: 0, active: inbox.active, waiting: inbox.waiting, delayed: inbox.delayed },
			};
			this.latest = stats;
			for (const handler of this.subscribers) handler(stats);
		} catch (error) {
			this.logger.error(error instanceof Error ? error : String(error));
		} finally {
			this.polling = false;
		}
	}

	public onApplicationShutdown(): void {
		clearInterval(this.intervalId);
		this.intervalId = undefined;
		this.subscribers.clear();
		this.latest = undefined;
	}
}
