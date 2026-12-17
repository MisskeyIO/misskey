/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { NestFactory } from '@nestjs/core';
import { init } from 'slacc';
import { NestLogger } from '@/NestLogger.js';
import { envOption } from '@/env.js';
import type { Config } from '@/config.js';
import { HealthServer } from './health-server.js';
import type { ShutdownTask } from './shutdown-handler.js';

export const hasDedicatedServer = envOption.onlyStreaming || (envOption.onlyQueue && envOption.healthCheckPort !== undefined);

let slaccInitialized = false;

export function initExtraThreadPool(config: Config) {
	if (slaccInitialized) return;

	const threadPoolSize = Math.max(config.threadPoolSize, 1);

	init(threadPoolSize);

	slaccInitialized = true;
}

export async function server() {
	const { MainModule } = await import('../MainModule.js');
	const { ServerService } = await import('../server/ServerService.js');

	const app = await NestFactory.createApplicationContext(MainModule, {
		logger: new NestLogger(),
	});
	app.enableShutdownHooks();

	const serverService = app.get(ServerService);
	await serverService.launch();

	if (process.env.NODE_ENV !== 'test' && !envOption.noDaemons) {
		const { ChartManagementService } = await import('../core/chart/ChartManagementService.js');

		app.get(ChartManagementService).start();
	}

	return app;
}

export async function jobQueue(waitUntilReady = false, onWorkerFailure?: () => void) {
	const { QueueProcessorModule } = await import('../queue/QueueProcessorModule.js');
	const { QueueProcessorService } = await import('../queue/QueueProcessorService.js');
	const { ChartManagementService } = await import('../core/chart/ChartManagementService.js');

	const jobQueue = await NestFactory.createApplicationContext(QueueProcessorModule, {
		logger: new NestLogger(),
		abortOnError: !waitUntilReady,
	});
	const start = jobQueue.get(QueueProcessorService).start(waitUntilReady, onWorkerFailure);
	if (waitUntilReady) {
		try {
			await start;
		} catch (error) {
			await jobQueue.close();
			throw error;
		}
	} else {
		jobQueue.enableShutdownHooks();
		void start;
	}
	if (!envOption.noDaemons) {
		jobQueue.get(ChartManagementService).start();
	}

	return jobQueue;
}

export async function launchDedicatedServer(config: Config): Promise<ShutdownTask> {
	if (envOption.onlyStreaming) {
		const { StreamingOnlyModule } = await import('../StreamingOnlyModule.js');
		const { StreamingOnlyServerService } = await import('../server/StreamingOnlyServerService.js');
		const app = await NestFactory.createApplicationContext(StreamingOnlyModule, { logger: new NestLogger(), abortOnError: false });
		try {
			await app.get(StreamingOnlyServerService).launch();
		} catch (error) {
			await app.close();
			throw error;
		}
		return () => app.close();
	}

	const port = envOption.healthCheckPort;
	if (port === undefined) throw new Error('Queue health check port is required');

	const health = new HealthServer();
	const app = await jobQueue(true, () => health.markNotReady());
	try {
		await health.start(port, config.bind);
	} catch (error) {
		await app.close();
		throw error;
	}

	return async () => {
		try {
			await health.close();
		} finally {
			await app.close();
		}
	};
}
