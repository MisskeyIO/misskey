/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { constants, PerformanceObserver } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import type Logger from '@/logger.js';
import { isShutdownInProgress } from './shutdown-handler.js';
import type { PerformanceNodeEntry } from 'node:perf_hooks';

type NodeMemoryLoggingOptions = {
	enabled: boolean;
	logger: Pick<Logger, 'info'>;
	processRole: 'primary' | 'worker' | 'standalone';
};

const INTERVAL_MS = 60_000;

export function installNodeMemoryLogging({ enabled, logger, processRole }: NodeMemoryLoggingOptions): (() => void) | undefined {
	if (!enabled || isShutdownInProgress()) return;

	let majorGcCount = 0;
	let majorGcDurationMs = 0;
	let postMajorGcHeapUsedBytes: number | undefined;

	const observer = new PerformanceObserver(list => {
		const previousMajorGcCount = majorGcCount;
		for (const entry of list.getEntries()) {
			const detail: { kind?: number } | undefined = (entry as PerformanceNodeEntry).detail;
			if (detail?.kind !== constants.NODE_PERFORMANCE_GC_MAJOR) continue;
			majorGcCount++;
			majorGcDurationMs += entry.duration;
		}
		if (majorGcCount !== previousMajorGcCount) {
			// Sample once at delivery of the latest major GC notification, which may batch multiple entries.
			postMajorGcHeapUsedBytes = getHeapStatistics().used_heap_size;
		}
	});
	observer.observe({ entryTypes: ['gc'] });

	const timer = setInterval(() => {
		if (isShutdownInProgress()) {
			stop();
			return;
		}

		const { heapUsed, heapTotal, rss, external, arrayBuffers } = process.memoryUsage();
		const attributes = {
			processRole,
			uptimeSeconds: process.uptime(),
			heapUsedBytes: heapUsed,
			heapTotalBytes: heapTotal,
			rssBytes: rss,
			externalBytes: external,
			arrayBuffersBytes: arrayBuffers,
			heapLimitBytes: getHeapStatistics().heap_size_limit,
			majorGcCount,
			majorGcDurationMs,
			...(postMajorGcHeapUsedBytes === undefined ? {} : { postMajorGcHeapUsedBytes }),
		};
		majorGcCount = 0;
		majorGcDurationMs = 0;
		postMajorGcHeapUsedBytes = undefined;

		logger.info({ message: 'Node.js memory', attributes });
	}, INTERVAL_MS);
	timer.unref();

	function stop(): void {
		clearInterval(timer);
		observer.disconnect();
		process.removeListener('exit', stop);
	}

	process.once('exit', stop);
	return stop;
}
