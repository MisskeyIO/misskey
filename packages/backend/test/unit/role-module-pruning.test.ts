/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';

beforeEach(() => {
	vi.resetModules();
	for (const key of ['MK_ONLY_QUEUE', 'MK_ONLY_SERVER', 'MK_ONLY_STREAMING', 'MK_QUEUE_WORKERS', 'MK_DISABLE_STREAMING', 'MK_ENDPOINT_ALLOWLIST', 'QUEUE_WORKER_INDEX']) {
		vi.stubEnv(key, undefined);
	}
});

afterEach(() => {
	vi.doUnmock('@fastify/http-proxy');
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

test('the dedicated deliver role boots with only its core providers and flushes its three charts on shutdown', async () => {
	vi.stubEnv('MK_ONLY_QUEUE', 'true');
	vi.stubEnv('MK_QUEUE_WORKERS', 'deliver');

	const { QueueProcessorModule } = await import('@/queue/QueueProcessorModule.js');
	const { QueueProcessorService } = await import('@/queue/QueueProcessorService.js');
	const { DeliverOnlyCoreModule } = await import('@/queue/DeliverOnlyCoreModule.js');
	const { DeliverProcessorService } = await import('@/queue/processors/DeliverProcessorService.js');
	const { ChartManagementService } = await import('@/core/chart/ChartManagementService.js');
	const { default: ApRequestChart } = await import('@/core/chart/charts/ap-request.js');
	const { default: FederationChart } = await import('@/core/chart/charts/federation.js');
	const { default: InstanceChart } = await import('@/core/chart/charts/instance.js');
	const { default: NotesChart } = await import('@/core/chart/charts/notes.js');
	const { loadConfig } = await import('@/config.js');
	const { createPostgresDataSource } = await import('@/postgres.js');
	const { entity: apRequestEntity } = await import('@/core/chart/charts/entities/ap-request.js');

	const app = await Test.createTestingModule({ imports: [QueueProcessorModule] }).compile();
	const apRequest = app.get(ApRequestChart);
	const saves = [
		vi.spyOn(app.get(FederationChart), 'save'),
		vi.spyOn(app.get(InstanceChart), 'save'),
		vi.spyOn(apRequest, 'save'),
	];
	try {
		await app.init();
		const modules = [...app.get(ModulesContainer).values()];
		expect(modules.some(module => module.metatype === DeliverOnlyCoreModule)).toBe(true);
		expect(modules.some(module => module.metatype.name === 'CoreModule')).toBe(false);
		expect(modules.some(module => module.providers.has(NotesChart))).toBe(false);
		expect(app.get(DeliverProcessorService)).toBeInstanceOf(DeliverProcessorService);
		const queue = app.get(QueueProcessorService);
		expect(queue).toBeInstanceOf(QueueProcessorService);
		await queue.start(true);
		const manager = app.get(ChartManagementService);
		expect(manager).toBeInstanceOf(ChartManagementService);
		await manager.start();
		await apRequest.deliverSucc();

		// The test environment otherwise skips chart persistence at shutdown.
		vi.stubEnv('NODE_ENV', 'production');
	} finally {
		await app.close();
	}
	for (const save of saves) expect(save).toHaveBeenCalledTimes(1);

	const db = await createPostgresDataSource(loadConfig()).initialize();
	try {
		expect(await db.getRepository(apRequestEntity.hour).count()).toBe(1);
		expect(await db.getRepository(apRequestEntity.day).count()).toBe(1);
	} finally {
		await db.destroy();
	}
});

test.each([
	[undefined, 'deliver'],
	['true', undefined],
	['true', 'deliver,inbox'],
])('uses the full core with MK_ONLY_QUEUE=%s and MK_QUEUE_WORKERS=%s', async (onlyQueue, workers) => {
	vi.stubEnv('MK_ONLY_QUEUE', onlyQueue);
	vi.stubEnv('MK_QUEUE_WORKERS', workers);
	const { QueueProcessorModule } = await import('@/queue/QueueProcessorModule.js');
	const { CoreModule } = await import('@/core/CoreModule.js');
	expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, QueueProcessorModule)).toContain(CoreModule);
});

test.each([
	{ allowlist: undefined, disableStreaming: undefined, builtAssets: true },
	{ allowlist: ' meta,drive/files/create, drive/files/upload-from-url ,meta ', disableStreaming: 'true', builtAssets: true },
	{ allowlist: '', disableStreaming: 'false', builtAssets: false },
])('boots HTTP with endpoint allowlist $allowlist and disableStreaming $disableStreaming', async ({ allowlist, disableStreaming, builtAssets }) => {
	vi.stubEnv('MK_ONLY_SERVER', 'true');
	vi.stubEnv('MK_ENDPOINT_ALLOWLIST', allowlist);
	vi.stubEnv('MK_DISABLE_STREAMING', disableStreaming);
	vi.stubEnv('MK_DISABLE_BULL_BOARD', 'true');
	// Rolldown defines this in the production build.
	vi.stubGlobal('_SUMMALY_VERSION_', 'test');

	const registerProxy = vi.fn();
	const loadProxy = vi.fn(() => ({
		default: (fastify: unknown, options: unknown, done: () => void) => {
			registerProxy(options);
			done();
		},
	}));
	vi.doMock('@fastify/http-proxy', loadProxy);

	const { MainModule } = await import('@/MainModule.js');
	const { ServerModule } = await import('@/server/ServerModule.js');
	const { ServerService } = await import('@/server/ServerService.js');
	const { AuthenticateService } = await import('@/server/api/AuthenticateService.js');
	const { EndpointsModule } = await import('@/server/api/EndpointsModule.js');
	const { default: endpoints } = await import('@/server/api/endpoints.js');
	const { StreamingApiServerService } = await import('@/server/api/StreamingApiServerService.js');
	const { QueueStatsService } = await import('@/daemons/QueueStatsService.js');
	const { default: MainStreamConnection } = await import('@/server/api/stream/Connection.js');
	const { MainChannel } = await import('@/server/api/stream/channels/main.js');
	const { loadConfig } = await import('@/config.js');
	const { DI } = await import('@/di-symbols.js');

	expect(loadProxy).not.toHaveBeenCalled();
	const config = {
		...loadConfig(),
		port: 0,
		socket: undefined,
		frontendManifestExists: builtAssets,
		frontendEmbedManifestExists: builtAssets,
	};
	const app = await Test.createTestingModule({ imports: [MainModule] })
		.overrideProvider(DI.config).useValue(config)
		.compile();
	const server = app.get(ServerService);

	try {
		await app.init();
		await server.launch();

		const modules = [...app.get(ModulesContainer).values()];
		const endpointModule = modules.find(module => module.metatype === EndpointsModule);
		const httpModule = modules.find(module => module.metatype === ServerModule);
		if (!endpointModule || !httpModule) throw new Error('Missing HTTP modules');
		const endpointNames = [...endpointModule.providers.keys()]
			.flatMap(token => typeof token === 'string' && token.startsWith('ep:') ? [token.slice(3)] : []);
		const expected = allowlist === undefined
			? endpoints.map(endpoint => endpoint.name)
			: [...new Set(allowlist.split(',').map(name => name.trim()).filter(Boolean))];
		expect(endpointNames.sort()).toEqual(expected.sort());
		for (const token of [StreamingApiServerService, MainStreamConnection, QueueStatsService, MainChannel]) {
			expect(httpModule.providers.has(token)).toBe(disableStreaming !== 'true');
		}
		expect(server.fastify.server.listenerCount('upgrade')).toBe(disableStreaming === 'true' ? 0 : 1);

		expect((await server.fastify.inject({ method: 'POST', url: '/api/meta', payload: { detail: false } })).statusCode).toBe(allowlist === '' ? 404 : 200);
		expect((await server.fastify.inject({ method: 'POST', url: '/api/emojis', payload: {} })).statusCode).toBe(allowlist === undefined ? 200 : 404);
		expect((await server.fastify.inject({ method: 'POST', url: '/api/drive/files/create' })).statusCode).toBe(allowlist === '' ? 404 : 400);

		if (disableStreaming === undefined) {
			vi.spyOn(app.get(AuthenticateService), 'authenticate').mockResolvedValue([null, null]);
			const socket = new WebSocket(`ws://127.0.0.1:${server.fastify.addresses()[0].port}/streaming`);
			try {
				await once(socket, 'open');
			} finally {
				if (socket.readyState !== WebSocket.CLOSED) {
					const closed = once(socket, 'close');
					socket.close();
					await closed;
				}
			}
		}

		if (builtAssets) {
			expect(loadProxy).not.toHaveBeenCalled();
		} else {
			expect(loadProxy).toHaveBeenCalledTimes(1);
			expect(registerProxy).toHaveBeenCalledWith(expect.objectContaining({ prefix: '/vite', rewritePrefix: '/vite' }));
		}
	} finally {
		await app.close();
	}
});
