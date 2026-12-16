/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { constants } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { installNodeMemoryLogging } from '@/boot/node-memory-logger.js';

type GcEntry = { duration: number; detail: { kind: number } };
type ObserverCallback = (list: { getEntries: () => GcEntry[] }) => void;

const mocks = vi.hoisted(() => ({
	callback: undefined as ObserverCallback | undefined,
	observe: vi.fn(),
	disconnect: vi.fn(),
	getHeapStatistics: vi.fn<() => { heap_size_limit: number; used_heap_size: number }>(),
	isShutdownInProgress: vi.fn(() => false),
}));

vi.mock('node:perf_hooks', async importOriginal => ({
	...(await importOriginal<typeof import('node:perf_hooks')>()),
	PerformanceObserver: class {
		observe = mocks.observe;
		disconnect = mocks.disconnect;

		constructor(callback: ObserverCallback) {
			mocks.callback = callback;
		}
	},
}));

vi.mock('node:v8', () => ({ getHeapStatistics: mocks.getHeapStatistics }));
vi.mock('@/boot/shutdown-handler.js', () => ({ isShutdownInProgress: mocks.isShutdownInProgress }));

function deliverGcEntries(...entries: GcEntry[]): void {
	if (!mocks.callback) throw new Error('GC observer is not installed');
	mocks.callback({ getEntries: () => entries });
}

describe('Node.js memory logging', () => {
	const logger = { info: vi.fn() };
	let stop: ReturnType<typeof installNodeMemoryLogging>;

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		mocks.callback = undefined;
		mocks.getHeapStatistics.mockReturnValue({ heap_size_limit: 1000, used_heap_size: 150 });
		mocks.isShutdownInProgress.mockReturnValue(false);
		vi.spyOn(process, 'memoryUsage').mockReturnValue({
			heapUsed: 200,
			heapTotal: 400,
			rss: 800,
			external: 80,
			arrayBuffers: 50,
		});
		vi.spyOn(process, 'uptime').mockReturnValue(90.5);
	});

	afterEach(() => {
		stop?.();
		stop = undefined;
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	test('creates neither an observer nor a timer when disabled', () => {
		const exitListeners = process.listeners('exit');
		stop = installNodeMemoryLogging({ enabled: false, logger, processRole: 'primary' });
		expect(stop).toBeUndefined();
		expect(mocks.callback).toBeUndefined();
		expect(vi.getTimerCount()).toBe(0);
		expect(process.listeners('exit')).toEqual(exitListeners);
		vi.advanceTimersByTime(60_000);
		expect(logger.info).not.toHaveBeenCalled();
	});

	test('logs once per minute and omits the post-major sample for minor-only intervals', () => {
		stop = installNodeMemoryLogging({ enabled: true, logger, processRole: 'worker' });
		expect(mocks.observe).toHaveBeenCalledExactlyOnceWith({ entryTypes: ['gc'] });
		deliverGcEntries({ duration: 2, detail: { kind: constants.NODE_PERFORMANCE_GC_MINOR } });
		expect(mocks.getHeapStatistics).not.toHaveBeenCalled();

		vi.advanceTimersByTime(59_999);
		expect(logger.info).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(logger.info).toHaveBeenCalledExactlyOnceWith({
			message: 'Node.js memory',
			attributes: {
				processRole: 'worker',
				uptimeSeconds: 90.5,
				heapUsedBytes: 200,
				heapTotalBytes: 400,
				rssBytes: 800,
				externalBytes: 80,
				arrayBuffersBytes: 50,
				heapLimitBytes: 1000,
				majorGcCount: 0,
				majorGcDurationMs: 0,
			},
		});
	});

	test('counts batched major GCs, keeps the last major notification sample and resets the interval', () => {
		stop = installNodeMemoryLogging({ enabled: true, logger, processRole: 'standalone' });
		const major = constants.NODE_PERFORMANCE_GC_MAJOR;
		const minor = constants.NODE_PERFORMANCE_GC_MINOR;
		deliverGcEntries(
			{ duration: 1.25, detail: { kind: major } },
			{ duration: 20, detail: { kind: minor } },
			{ duration: 2.5, detail: { kind: major } },
		);
		expect(mocks.getHeapStatistics).toHaveBeenCalledTimes(1);
		mocks.getHeapStatistics.mockReturnValue({ heap_size_limit: 1000, used_heap_size: 125 });
		deliverGcEntries({ duration: 4.5, detail: { kind: major } });
		mocks.getHeapStatistics.mockReturnValue({ heap_size_limit: 1000, used_heap_size: 175 });
		deliverGcEntries({ duration: 20, detail: { kind: minor } });
		expect(mocks.getHeapStatistics).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(60_000);
		expect(logger.info.mock.calls[0][0].attributes).toMatchObject({
			majorGcCount: 3,
			majorGcDurationMs: 8.25,
			postMajorGcHeapUsedBytes: 125,
		});

		vi.advanceTimersByTime(60_000);
		const second = logger.info.mock.calls[1][0].attributes;
		expect(second).toMatchObject({ majorGcCount: 0, majorGcDurationMs: 0 });
		expect(second).not.toHaveProperty('postMajorGcHeapUsedBytes');
	});

	test('unrefs its timer and releases the observer and exit hook on disposal', () => {
		const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
		stop = installNodeMemoryLogging({ enabled: true, logger, processRole: 'primary' });
		const timer: NodeJS.Timeout = setIntervalSpy.mock.results[0].value;
		expect(timer.hasRef()).toBe(false);
		expect(process.listeners('exit')).toContain(stop);

		stop?.();
		expect(process.listeners('exit')).not.toContain(stop);
		stop = undefined;
		expect(mocks.disconnect).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(60_000);
		expect(logger.info).not.toHaveBeenCalled();
	});

	test('releases the observer and skips logging if a tick coincides with shutdown', () => {
		stop = installNodeMemoryLogging({ enabled: true, logger, processRole: 'primary' });
		mocks.isShutdownInProgress.mockReturnValue(true);
		vi.advanceTimersByTime(60_000);
		expect(process.listeners('exit')).not.toContain(stop);
		stop = undefined;
		expect(mocks.disconnect).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
		expect(logger.info).not.toHaveBeenCalled();
	});
});

describe('MK_LOG_MEMORY', () => {
	afterEach(() => vi.unstubAllEnvs());

	test.each([undefined, '', 'false', '1', 'TRUE', 'true'])('parses %j as an exact opt-in', async value => {
		vi.resetModules();
		vi.stubEnv('MK_LOG_MEMORY', value);
		const { envOption } = await import('@/env.js');
		expect(envOption.logMemory).toBe(value === 'true');
	});
});
