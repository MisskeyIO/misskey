/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import cluster from 'node:cluster';
import Logger from '@/logger.js';
import { envOption } from '@/env.js';
import { loadConfig } from '@/config.js';
import type { Config } from '@/config.js';
import { configureLogging, shutdownLogging } from '@/logging/logging-runtime.js';
import { initTelemetry, shutdownTelemetry } from '@/core/telemetry/telemetry-registry.js';
import { hasDedicatedServer, initExtraThreadPool, jobQueue, launchDedicatedServer, server } from './common.js';
import { installShutdownSignalHandlers } from './shutdown-handler.js';
import type { ShutdownTask } from './shutdown-handler.js';

const logger = new Logger('core', 'cyan');
const bootLogger = logger.createSubLogger('boot', 'magenta');

/**
 * Init worker process
 */
export async function workerMain() {
	let config: Config;
	try {
		config = loadConfig();
		configureLogging(config.logging);
		logger.info(`Start worker process... pid: ${process.pid}`);
	} catch (e) {
		bootLogger.error(e instanceof Error ? e : new Error(String(e)), null, true);
		process.exit(1);
		return;
	}

	initExtraThreadPool(config);

	try {
		await initTelemetry(config);
	} catch (e) {
		bootLogger.error(e instanceof Error ? e : new Error(String(e)), null, true);
		process.exit(1);
	}
	let dedicatedServer: Promise<ShutdownTask> | undefined;
	installShutdownSignalHandlers({
		shutdownTasks: [
			async () => {
				if (dedicatedServer) await (await dedicatedServer)();
			},
			shutdownTelemetry,
			shutdownLogging,
		],
		onRegistered: message => bootLogger.info(message),
	});

	if (hasDedicatedServer) {
		try {
			dedicatedServer = launchDedicatedServer(config);
			await dedicatedServer;
		} catch (error) {
			bootLogger.error(error as Error, null, true);
			if (cluster.isWorker && process.send) {
				process.send('listenFailed', () => process.exit(1));
				return;
			}
			process.exit(1);
		}
	} else if (envOption.onlyServer) {
		await server();
	} else {
		await jobQueue();
	}

	if (cluster.isWorker) {
		// Send a 'ready' message to parent process
		process.send?.('ready');
	}
}
