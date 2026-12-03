/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createSecureContext } from 'node:tls';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { QueueModule } from '@/core/QueueModule.js';
import { DI } from '@/di-symbols.js';
import { createPostgresDataSource } from '@/postgres.js';
import { QueueProcessorService } from '@/queue/QueueProcessorService.js';
import type { Config, RedisOptionsSource } from '@/config.js';
import type { ModuleRef } from '@nestjs/core';
import type { QueueOptions, RedisConnection, WorkerOptions } from 'bullmq';

const { Queue, Worker } = vi.hoisted(() => ({
	Queue: vi.fn(class {
		constructor(
			readonly name: string,
			readonly options: QueueOptions,
			readonly Connection: typeof RedisConnection,
		) {}

		close = vi.fn(async () => {});
	}),
	Worker: vi.fn(class {
		constructor(readonly name: string, readonly processor: unknown, readonly options: WorkerOptions) {}

		on = vi.fn(() => this);
		run = vi.fn(async () => {});
		waitUntilReady = vi.fn(async () => {});
		close = vi.fn(async () => {});
	}),
}));

vi.mock('bullmq', async (importOriginal) => ({
	...await importOriginal<typeof import('bullmq')>(),
	Queue,
	Worker,
}));

vi.mock('@/core/CoreModule.js', async () => {
	const { Module } = await import('@nestjs/common');
	@Module({})
	class CoreModule {}
	return { CoreModule };
});

vi.mock('@/GlobalModule.js', async () => {
	const { Module } = await import('@nestjs/common');
	@Module({})
	class GlobalModule {}
	return { GlobalModule };
});

const redisConfig: RedisOptionsSource = { host: 'redis', port: 6379, pass: 'test', password: 'test', lazyConnect: true };

function queueConfig(): Config {
	return {
		redisForSystemQueue: redisConfig,
		redisForEndedPollNotificationQueue: redisConfig,
		redisForDeliverQueues: [{ ...redisConfig, queueNameSuffix: '0' }, { ...redisConfig, queueNameSuffix: '1' }],
		redisForInboxQueues: [{ ...redisConfig, queueNameSuffix: '0' }, { ...redisConfig, queueNameSuffix: '1' }],
		redisForDbQueue: redisConfig,
		redisForRelationshipQueues: [{ ...redisConfig, queueNameSuffix: '0' }, { ...redisConfig, queueNameSuffix: '1' }],
		redisForObjectStorageQueue: redisConfig,
		redisForWebhookDeliverQueue: redisConfig,
		bullmqQueueOptions: {},
		bullmqWorkerOptions: {},
	} as Config;
}

function createQueueModule(config: Config) {
	return Test.createTestingModule({ imports: [QueueModule] })
		.useMocker(token => token === DI.config ? config : undefined)
		.compile();
}

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

describe('BullMQ producer Redis connections', () => {
	beforeEach(() => {
		vi.stubEnv('MK_ONLY_QUEUE', undefined);
		vi.stubEnv('MK_ONLY_STREAMING', undefined);
	});

	test.each(['MK_ONLY_STREAMING', 'MK_ONLY_QUEUE'])('closes unused producers on %s without creating any queues', async role => {
		vi.stubEnv(role, 'true');
		const connect = vi.spyOn(Redis.prototype, 'connect');
		const app = await createQueueModule(queueConfig());
		await app.init();
		expect(app.get(QueueModule).deliverQueue.queues.map(queue => queue.name)).toEqual(['deliver-0', 'deliver-1']);
		await app.close();
		expect(Queue).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
	});

	test('starts Redis on first use and closes only the initialized producer', async () => {
		vi.stubEnv('MK_ONLY_QUEUE', 'true');
		const { Queue: RealQueue } = await vi.importActual<typeof import('bullmq')>('bullmq');

		function createRealQueue(name: string, opts: QueueOptions, Connection: typeof RedisConnection) {
			return new RealQueue(name, { ...opts, skipMetasUpdate: true }, Connection) as unknown as InstanceType<typeof Queue>;
		}

		Queue.mockImplementationOnce(createRealQueue);
		const connect = vi.spyOn(Redis.prototype, 'connect').mockImplementation(async function (this: Redis) {
			this.status = 'ready';
		});
		vi.spyOn(Redis.prototype, 'info').mockResolvedValue('redis_version:7.2.0\n');
		const quit = vi.spyOn(Redis.prototype, 'quit').mockResolvedValue('OK');
		const close = vi.spyOn(RealQueue.prototype, 'close');
		const app = await createQueueModule(queueConfig());
		try {
			await app.init();
			expect(connect).not.toHaveBeenCalled();
			const queue = app.get(QueueModule).deliverQueue.queues[1];
			const clients = await Promise.all([queue.waitUntilReady(), queue.waitUntilReady()]);
			expect(clients[0]).toBe(clients[1]);
			expect(connect).toHaveBeenCalledOnce();
			expect(Queue).toHaveBeenCalledExactlyOnceWith('deliver-1', expect.any(Object), expect.any(Function));
		} finally {
			await app.close();
		}
		expect(close).toHaveBeenCalledOnce();
		expect(quit).toHaveBeenCalledOnce();
	});

	test('shares equivalent options across queue names and prefixes while preserving queue keys', async () => {
		const fromUrl = { ...redisConfig, url: 'redis://redis:6379/0' };
		const config = {
			...queueConfig(),
			redisForWebhookDeliverQueue: fromUrl,
			redisForDbQueue: { ...redisConfig, db: 0, enableAutoPipelining: false, maxRetriesPerRequest: 3, prefix: 'db-prefix' },
		};
		const app = await createQueueModule(config);
		try {
			expect(Queue).toHaveBeenCalledTimes(13);
			const connections = new Set(Queue.mock.instances.map(queue => queue.options.connection));
			expect(connections.size).toBe(1);
			expect([...connections][0]).toBeInstanceOf(Redis);
			expect(Queue).toHaveBeenCalledWith('db', expect.objectContaining({ prefix: '{db-prefix:queue:db}' }), expect.any(Function));
			expect(Queue).toHaveBeenCalledWith('deliver-1', expect.objectContaining({ prefix: '{queue:deliver-1}' }), expect.any(Function));
		} finally {
			await app.close();
		}
	});

	test('uses pass as a fallback and lets the explicit password take precedence', async () => {
		const config = {
			...queueConfig(),
			redisForDbQueue: { ...redisConfig, pass: 'fallback', password: undefined },
			redisForWebhookDeliverQueue: { ...redisConfig, pass: 'ignored' },
		};
		const app = await createQueueModule(config);
		try {
			const clientFor = (name: string) => Queue.mock.instances.find(queue => queue.name === name)?.options.connection as Redis;
			expect(clientFor('db').options.password).toBe('fallback');
			expect(clientFor('db').options).not.toHaveProperty('pass');
			expect(clientFor('userWebhookDeliver')).toBe(clientFor('system'));
			expect(clientFor('system').options.password).toBe('test');
		} finally {
			await app.close();
		}
	});

	test('respects URL credentials, database and TLS when pooling', async () => {
		const config = {
			...queueConfig(),
			redisForDeliverQueues: [
				{ ...redisConfig, url: 'redis://user:p%40ss@redis:6379/2', queueNameSuffix: 'url' },
				{ ...redisConfig, username: 'user', password: 'p@ss', db: 2, queueNameSuffix: 'options' },
				{ ...redisConfig, url: 'redis://user:other@redis/2', queueNameSuffix: 'password' },
				{ ...redisConfig, url: 'redis://user:p%40ss@redis/3', queueNameSuffix: 'db' },
				{ ...redisConfig, url: 'rediss://user:p%40ss@redis/2', queueNameSuffix: 'tls' },
			],
		};
		const app = await createQueueModule(config);
		try {
			const deliverClients = new Map(Queue.mock.instances
				.filter(queue => queue.name.startsWith('deliver-'))
				.map(queue => [queue.name, queue.options.connection]));
			expect(deliverClients.get('deliver-url')).toBe(deliverClients.get('deliver-options'));
			expect(new Set(deliverClients.values()).size).toBe(4);
		} finally {
			await app.close();
		}
	});

	test('keeps distinct connection options separate and compares nested options independent of key order', async () => {
		const retry = () => 500;
		const secureContext = createSecureContext();
		const config = {
			...queueConfig(),
			redisForDeliverQueues: [
				{ ...redisConfig, db: 1, queueNameSuffix: 'db' },
				{ ...redisConfig, host: 'other-redis', queueNameSuffix: 'host' },
				{ ...redisConfig, port: 6380, queueNameSuffix: 'port' },
				{ ...redisConfig, password: 'other', queueNameSuffix: 'password' },
				{ ...redisConfig, username: 'other', queueNameSuffix: 'username' },
				{ ...redisConfig, family: 6, queueNameSuffix: 'family' },
				{ ...redisConfig, path: '/tmp/test.sock', queueNameSuffix: 'path' },
				{ ...redisConfig, enableAutoPipelining: true, queueNameSuffix: 'pipelining' },
				{ ...redisConfig, tls: { ca: Buffer.from('a'), servername: 'redis' }, queueNameSuffix: 'tls-a' },
				{ ...redisConfig, tls: { servername: 'redis', ca: Buffer.from('a') }, queueNameSuffix: 'tls-a-copy' },
				{ ...redisConfig, tls: { ca: Buffer.from('b'), servername: 'redis' }, queueNameSuffix: 'tls-b' },
				{ ...redisConfig, tls: { secureContext }, queueNameSuffix: 'tls-context-a' },
				{ ...redisConfig, tls: { secureContext }, queueNameSuffix: 'tls-context-a-copy' },
				{ ...redisConfig, tls: { secureContext: createSecureContext() }, queueNameSuffix: 'tls-context-b' },
				{ ...redisConfig, retryStrategy: retry, queueNameSuffix: 'retry-a' },
				{ ...redisConfig, retryStrategy: retry, queueNameSuffix: 'retry-a-copy' },
				{ ...redisConfig, retryStrategy: () => 500, queueNameSuffix: 'retry-b' },
			],
		};
		const app = await createQueueModule(config);
		try {
			const queues = Queue.mock.instances;
			const deliverClients = new Map(queues.filter(queue => queue.name.startsWith('deliver-'))
				.map(queue => [queue.name, queue.options.connection]));
			expect(new Set(queues.map(queue => queue.options.connection)).size).toBe(15);
			expect(new Set(deliverClients.values()).size).toBe(14);
			expect(deliverClients.get('deliver-tls-a-copy')).toBe(deliverClients.get('deliver-tls-a'));
			expect(deliverClients.get('deliver-tls-context-a-copy')).toBe(deliverClients.get('deliver-tls-context-a'));
			expect(deliverClients.get('deliver-retry-a-copy')).toBe(deliverClients.get('deliver-retry-a'));
		} finally {
			await app.close();
		}
	});

	test('waits for every queue to close before disposing its shared clients, even on a queue close error', async () => {
		const config = { ...queueConfig(), redisForDbQueue: { ...redisConfig, db: 1 } };
		const app = await createQueueModule(config);
		const queues = Queue.mock.instances;
		const [ready, waiting] = [...new Set(queues.map(queue => queue.options.connection as Redis))];
		ready.status = 'ready';
		const quit = vi.spyOn(ready, 'quit').mockResolvedValue('OK');
		const disconnect = vi.spyOn(waiting, 'disconnect');

		const queueClosing = Promise.withResolvers<void>();
		queues[0].close.mockReturnValueOnce(queueClosing.promise);
		queues[1].close.mockRejectedValueOnce(new Error('queue close failed'));
		const queueModule = app.get(QueueModule);
		const closing = app.close();
		await vi.waitFor(() => expect(queues.every(queue => queue.close.mock.calls.length === 1)).toBe(true));
		expect(quit).not.toHaveBeenCalled();
		expect(disconnect).not.toHaveBeenCalled();

		queueClosing.resolve();
		await expect(closing).rejects.toThrow('Failed to close BullMQ producer queues');
		await expect(queueModule.dispose()).rejects.toThrow('Failed to close BullMQ producer queues');
		expect(quit).toHaveBeenCalledOnce();
		expect(disconnect).toHaveBeenCalledOnce();
	});
	test('can disconnect while BullMQ is still waiting for Redis to become ready', async () => {
		const app = await createQueueModule(queueConfig());
		const { options, Connection } = Queue.mock.instances[0];
		const client = options.connection as Redis;
		const { Queue: RealQueue } = await vi.importActual<typeof import('bullmq')>('bullmq');
		client.status = 'connecting';
		const queue = new RealQueue('starting', options, Connection);
		const reportedError = vi.fn();
		queue.on('error', reportedError);
		const error = new Error('Redis unavailable');
		const ready = expect(queue.waitUntilReady()).rejects.toThrow(error.message);
		client.emit('error', error);
		expect(reportedError).toHaveBeenCalledExactlyOnceWith(error);

		await queue.close();
		await app.close();
		client.status = 'end';
		client.emit('end');
		await ready;
	});
});

describe('MK_QUEUE_WORKERS', () => {
	let recoverSchedules: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.stubEnv('MK_QUEUE_WORKERS', undefined);
		vi.stubEnv('QUEUE_WORKER_INDEX', undefined);
		recoverSchedules = vi.fn(async () => {});
	});

	function createService() {
		const logger = { createSubLogger: () => ({}) };
		const moduleRef = { get: () => ({ process: recoverSchedules }) } as unknown as ModuleRef;
		const service = new QueueProcessorService(
			queueConfig(),
			{ logger } as unknown as ConstructorParameters<typeof QueueProcessorService>[1],
			{} as ConstructorParameters<typeof QueueProcessorService>[2],
			moduleRef,
		);
		service.onModuleInit();
		return service;
	}

	test.each([undefined, '', '  '])('uses all configured worker families by default (%s), respecting the shard index', async allowlist => {
		vi.stubEnv('MK_QUEUE_WORKERS', allowlist);
		vi.stubEnv('QUEUE_WORKER_INDEX', '1');
		const service = createService();
		expect(Worker.mock.calls.map(([name]) => name)).toEqual([
			'system', 'db', 'deliver-1', 'inbox-1', 'userWebhookDeliver', 'systemWebhookDeliver',
			'relationship-1', 'objectStorage', 'endedPollNotification', 'postScheduledNote',
		]);
		await service.start(true);
		expect(recoverSchedules).toHaveBeenCalledOnce();
		await service.stop();
	});

	test.each([
		['  DeLiVer , deliver ', ['deliver-1'], false],
		['inbox', ['inbox-1'], false],
		['system,db,objectStorage,userWebhook,systemWebhook,endedPollNotification,relationship', [
			'system', 'db', 'userWebhookDeliver', 'systemWebhookDeliver',
			'relationship-1', 'objectStorage', 'endedPollNotification', 'postScheduledNote',
		], true],
	] as const)('constructs and runs only the selected workers for %s', async (allowlist, names, runsSystem) => {
		vi.stubEnv('MK_QUEUE_WORKERS', allowlist);
		vi.stubEnv('QUEUE_WORKER_INDEX', '1');
		const service = createService();
		expect(Worker.mock.calls.map(([name]) => name)).toEqual(names);
		for (const { options: opts } of Worker.mock.instances) {
			expect(opts.autorun).toBe(false);
			expect(opts.connection).toEqual(expect.objectContaining({ maxRetriesPerRequest: null }));
		}

		await service.start(true);
		await service.onApplicationShutdown();
		expect(recoverSchedules).toHaveBeenCalledTimes(runsSystem ? 1 : 0);
		for (const worker of Worker.mock.instances) {
			expect(worker.run).toHaveBeenCalledOnce();
			expect(worker.waitUntilReady).toHaveBeenCalledOnce();
			expect(worker.close).toHaveBeenCalledOnce();
		}
	});

	test.each([
		['deliver, unknown', undefined, /Unknown worker family "unknown" in MK_QUEUE_WORKERS/],
		[' , , ', undefined, /MK_QUEUE_WORKERS selected no workers/],
		['inbox', '10', /MK_QUEUE_WORKERS selected no workers/],
	] as const)('rejects unusable allowlists (%s) before opening worker connections', (allowlist, index, error) => {
		vi.stubEnv('MK_QUEUE_WORKERS', allowlist);
		vi.stubEnv('QUEUE_WORKER_INDEX', index);
		expect(createService).toThrow(error);
		expect(Worker).not.toHaveBeenCalled();
	});
});

describe('QueueProcessorModule', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.stubEnv('QUEUE_WORKER_INDEX', '1');
	});

	test.each([
		['deliver', 1, ['DeliverProcessorService'], ['deliver-1']],
		['inbox', 1, ['InboxProcessorService'], ['inbox-1']],
		[undefined, 41, undefined, [
			'system', 'db', 'deliver-1', 'inbox-1', 'userWebhookDeliver', 'systemWebhookDeliver',
			'relationship-1', 'objectStorage', 'endedPollNotification', 'postScheduledNote',
		]],
	] as const)('instantiates and starts the enabled families (%s)', async (allowlist, count, processorNames, workerNames) => {
		vi.stubEnv('MK_QUEUE_WORKERS', allowlist);
		const { QueueProcessorModule } = await import('@/queue/QueueProcessorModule.js');
		const { QueueProcessorService: Service } = await import('@/queue/QueueProcessorService.js');
		const { LoggerService } = await import('@/core/LoggerService.js');
		const { DI: tokens } = await import('@/di-symbols.js');
		const createSubLogger = vi.fn(() => ({ info: vi.fn(), warn: vi.fn() }));
		const app = await Test.createTestingModule({ imports: [QueueProcessorModule] })
			.useMocker(token => {
				if (token === tokens.config) return queueConfig();
				if (token === LoggerService) return { getLogger: () => ({ createSubLogger }) };
				return {};
			})
			.compile();
		try {
			const modules = app.get(ModulesContainer);
			const processors = [...modules.values()]
				.filter(module => module.metatype === QueueProcessorModule)
				.flatMap(module => [...module.providers.values()])
				.filter(provider => provider.metatype !== Service && provider.metatype?.name.endsWith('ProcessorService'));
			expect(processors).toHaveLength(count);
			for (const processor of processors) {
				expect(processor.instance).toBeInstanceOf(processor.metatype);
				expect(processor.instance).toHaveProperty('logger');
			}
			if (processorNames) expect(processors.map(processor => processor.metatype?.name)).toEqual(processorNames);

			await app.init();
			await app.get(Service).start(true);
			expect(Worker.mock.calls.map(([name]) => name)).toEqual(workerNames);
			for (const worker of Worker.mock.instances) expect(worker.run).toHaveBeenCalledOnce();
		} finally {
			await app.close();
		}
	});

	test('rejects unknown worker families with the existing validation error', async () => {
		vi.stubEnv('MK_QUEUE_WORKERS', 'deliver,xyz');
		await expect(import('@/queue/QueueProcessorModule.js')).rejects.toThrow(
			'Unknown worker family "xyz" in MK_QUEUE_WORKERS. Supported families: system, endedpollnotification, deliver, inbox, relationship, objectstorage, userwebhook, systemwebhook, db',
		);
		expect(Worker).not.toHaveBeenCalled();
	});
});

describe('TypeORM in-memory query cache', () => {
	beforeEach(() => {
		vi.stubEnv('NODE_ENV', 'production');
		vi.stubEnv('MK_ONLY_QUEUE', undefined);
		vi.stubEnv('MK_ONLY_STREAMING', undefined);
	});

	function dataSource(disableCache?: boolean) {
		return createPostgresDataSource({ db: { disableCache } } as Config);
	}

	test('unrefs a single GC timer, clears cached rows and stops GC on disconnect, and restarts on reconnect', async () => {
		vi.useFakeTimers();
		const setInterval = vi.spyOn(globalThis, 'setInterval');
		const cache = dataSource().queryResultCache;
		assert(cache);
		expect(vi.getTimerCount()).toBe(0);

		await cache.connect();
		await cache.connect();
		expect(setInterval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 180_000);
		expect(setInterval.mock.results[0].value.hasRef()).toBe(false);
		const options = { identifier: 'stats', result: '[]', duration: 100, time: Date.now() };
		await cache.storeInCache(options, undefined);
		await expect(cache.getFromCache(options)).resolves.toEqual(options);

		await cache.disconnect();
		expect(vi.getTimerCount()).toBe(0);
		await expect(cache.getFromCache(options)).resolves.toBeUndefined();
		await cache.connect();
		expect(vi.getTimerCount()).toBe(1);
		await cache.disconnect();
		expect(vi.getTimerCount()).toBe(0);
	});

	test.each(['MK_ONLY_QUEUE', 'MK_ONLY_STREAMING'])('disables caching on %s unless explicitly enabled', role => {
		vi.stubEnv(role, 'true');
		expect(dataSource().options.cache).toBe(false);
		expect(dataSource().queryResultCache).toBeUndefined();
		expect(dataSource(false).queryResultCache).toBeDefined();
	});

	test('keeps caching on HTTP roles unless disabled in config, and disables it in tests', () => {
		vi.stubEnv('MK_ONLY_QUEUE', 'false');
		vi.stubEnv('MK_ONLY_STREAMING', 'false');
		expect(dataSource().queryResultCache).toBeDefined();
		expect(dataSource(true).options.cache).toBe(false);
		vi.stubEnv('NODE_ENV', 'test');
		expect(dataSource(false).options.cache).toBe(false);
	});
});
