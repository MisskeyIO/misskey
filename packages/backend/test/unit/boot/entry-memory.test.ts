/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { afterEach, expect, test, vi } from 'vitest';

const boot = vi.hoisted(() => ({
	cluster: { isPrimary: true, isWorker: false, on: vi.fn() },
	masterMain: vi.fn(),
	workerMain: vi.fn(),
	install: vi.fn(),
}));

vi.mock('node:cluster', () => ({ default: boot.cluster }));
vi.mock('xev', () => ({ default: class { mount() {} } }));
vi.mock('@/logger.js', () => ({
	default: class {
		createSubLogger(name: string) {
			return { name };
		}
	},
}));
vi.mock('@/boot/process-error-handler.js', () => ({ installProcessErrorHandlers: vi.fn() }));
vi.mock('@/boot/shutdown-handler.js', () => ({ isShutdownInProgress: () => false }));
vi.mock('@/boot/master.js', () => ({ masterMain: boot.masterMain }));
vi.mock('@/boot/worker.js', () => ({ workerMain: boot.workerMain }));
vi.mock('@/boot/node-memory-logger.js', () => ({ installNodeMemoryLogging: boot.install }));

const stackTraceLimit = Error.stackTraceLimit;
const maxListeners = EventEmitter.defaultMaxListeners;

afterEach(() => {
	Error.stackTraceLimit = stackTraceLimit;
	EventEmitter.defaultMaxListeners = maxListeners;
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.clearAllMocks();
	vi.resetModules();
});

test.each([
	{ role: 'primary', setting: 'true', enabled: true },
	{ role: 'worker', setting: 'true', enabled: true },
	{ role: 'standalone', setting: 'true', enabled: true },
	{ role: 'primary', setting: undefined, enabled: false },
	{ role: 'worker', setting: 'false', enabled: false },
])('passes the $role memory logging setting ($setting) to the logger after startup', async ({ role, setting, enabled }) => {
	// Keep process listeners, the title and the test runner's IPC channel untouched.
	vi.stubGlobal('process', Object.create(process, {
		title: { value: '', writable: true },
		on: { value: vi.fn() },
		send: { value: undefined },
	}));
	vi.stubEnv('MK_LOG_MEMORY', setting);
	const { envOption } = await import('@/env.js');
	envOption.disableClustering = role === 'standalone';
	boot.cluster.isPrimary = role !== 'worker';
	boot.cluster.isWorker = role === 'worker';

	await import('@/boot/entry.js');

	const start = role === 'worker' ? boot.workerMain : boot.masterMain;
	expect(start).toHaveBeenCalledOnce();
	expect(start).toHaveBeenCalledBefore(boot.install);
	expect(boot.install).toHaveBeenCalledExactlyOnceWith({ enabled, logger: { name: 'memory' }, processRole: role });
});
