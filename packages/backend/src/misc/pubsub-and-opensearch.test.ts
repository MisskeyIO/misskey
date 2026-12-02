/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import 'reflect-metadata';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { Duplex } from 'node:stream';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GlobalModule } from '@/GlobalModule.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { DI } from '@/di-symbols.js';
import { StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';
import { ensureStreamingPubSubSubscribed } from '@/misc/redis-pubsub.js';
import type { Config } from '@/config.js';
import type { OpenSearchProvider } from '@/GlobalModule.js';
import type { FactoryProvider } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { IncomingMessage } from 'node:http';

const mocks = vi.hoisted(() => ({
	createRedisClient: vi.fn(),
	importOpenSearch: vi.fn(),
	constructOpenSearch: vi.fn(),
	search: vi.fn(async () => ({ body: { hits: { hits: [] } } })),
	close: vi.fn(async () => {}),
}));

vi.mock('@/core/UserService.js', () => ({ UserService: class {} }));
vi.mock('@/server/api/AuthenticateService.js', () => ({
	AuthenticateService: class {},
	AuthenticationError: class extends Error {},
}));
vi.mock('@/server/api/stream/Connection.js', () => ({ default: class {}, MAX_SEND_BUFFER_BYTES: 1024 }));
vi.mock('@/config.js', () => ({ loadConfig: () => ({}) }));
vi.mock('@/postgres.js', () => ({ createPostgresDataSource: vi.fn() }));
vi.mock('@/models/Meta.js', () => ({ MiMeta: class {} }));
vi.mock('@/models/RepositoryModule.js', () => ({ RepositoryModule: class {} }));
vi.mock('@/misc/redis-client.js', () => ({ createRedisClient: mocks.createRedisClient }));
vi.mock('@opensearch-project/opensearch', () => {
	mocks.importOpenSearch();
	return {
		Client: class {
			constructor() {
				mocks.constructOpenSearch();
			}

			search = mocks.search;
			close = mocks.close;
		},
	};
});

const host = 'misskey.example';
const openSearchConfig = {
	host,
	fulltextSearch: { provider: 'opensearch' },
	opensearch: {
		host: 'search.example',
		port: '9200',
		index: 'notes',
		user: '',
		pass: '',
	},
} satisfies Partial<Config>;

async function bootProvider(token: symbol, config: Partial<Config>) {
	const providers: FactoryProvider[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, GlobalModule);
	const provider = providers.find(provider => provider.provide === token);
	if (!provider) throw new Error(`Missing provider ${String(token)}`);
	const app = await Test.createTestingModule({
		providers: [provider, { provide: DI.config, useValue: config }],
	}).compile();
	return app.init();
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.clearAllMocks();
});

describe('Redis Pub/Sub', () => {
	test('routes internal events to a separate Redis topic and preserves the streaming topic', () => {
		const publish = vi.fn();
		const events = new GlobalEventService({ host } as Config, { publish } as unknown as Redis);

		events.publishInternalEvent('metaUpdated');
		events.publishBroadcastStream('emojiAdded');

		expect(publish.mock.calls).toEqual([
			[`${host}:internal`, JSON.stringify({ channel: 'internal', message: { type: 'metaUpdated', body: null } })],
			[host, JSON.stringify({ channel: 'broadcast', message: { type: 'emojiAdded', body: null } })],
		]);
	});

	test.each([
		['MK_ONLY_QUEUE', [`${host}:internal`]],
		['MK_ONLY_SERVER', [`${host}:internal`]],
		['MK_ONLY_STREAMING', [`${host}:internal`, host]],
		[undefined, [`${host}:internal`, host]],
	] as const)('subscribes to the expected topics at boot with mode %s', async (mode, topics) => {
		for (const name of ['MK_ONLY_QUEUE', 'MK_ONLY_SERVER', 'MK_ONLY_STREAMING']) {
			vi.stubEnv(name, name === mode ? 'true' : undefined);
		}
		const subscribe = vi.fn(async () => 1);
		const redis = { subscribe, disconnect: vi.fn() };
		mocks.createRedisClient.mockReturnValue(redis);

		const app = await bootProvider(DI.redisForSub, { host });
		try {
			expect(app.get(DI.redisForSub)).toBe(redis);
			expect(subscribe.mock.calls).toEqual(topics.map(topic => [topic]));
		} finally {
			await app.close();
		}
	});

	test('shares an in-flight streaming subscription and reuses it after Redis acknowledges it', async () => {
		const pending = Promise.withResolvers<number>();
		const subscribe = vi.fn(() => pending.promise);
		const redis = { subscribe } as unknown as Redis;

		const first = ensureStreamingPubSubSubscribed(redis, host);
		expect(ensureStreamingPubSubSubscribed(redis, host)).toBe(first);
		expect(subscribe).toHaveBeenCalledExactlyOnceWith(host);

		pending.resolve(2);
		await first;
		await ensureStreamingPubSubSubscribed(redis, host);
		expect(subscribe).toHaveBeenCalledOnce();
	});

	test('a failed streaming subscription can be retried', async () => {
		const subscribe = vi.fn().mockRejectedValueOnce(new Error('subscription failed')).mockResolvedValueOnce(2);
		const redis = { subscribe } as unknown as Redis;

		await expect(ensureStreamingPubSubSubscribed(redis, host)).rejects.toThrow('subscription failed');
		await expect(ensureStreamingPubSubSubscribed(redis, host)).resolves.toBeUndefined();
		expect(subscribe).toHaveBeenCalledTimes(2);
	});

	test('the server-only WebSocket fallback awaits the subscription before upgrading', async () => {
		vi.stubEnv('MK_ONLY_SERVER', 'true');
		const server = createServer();
		const redis = new EventEmitter();
		const subscribed = Promise.withResolvers<number>();
		const subscribing = Promise.withResolvers<void>();
		const subscribe = vi.fn(() => {
			subscribing.resolve();
			return subscribed.promise;
		});
		const stream = { init: vi.fn(), listen: vi.fn(), dispose: vi.fn() };
		const service = new StreamingApiServerService(
			Object.assign(redis, { subscribe }) as unknown as Redis,
			{ create: async () => stream, registerRequestByContextId: vi.fn() } as never,
			{ authenticate: async () => [null, null] } as never,
			{} as never,
			{ host } as Config,
		);
		service.attach(server);

		const write = vi.fn();
		const socket = new Duplex({
			read() {},
			write(chunk, _encoding, callback) {
				write(chunk.toString());
				callback();
			},
		});
		const request = {
			url: '/streaming',
			method: 'GET',
			headers: {
				host,
				upgrade: 'websocket',
				'sec-websocket-version': '13',
				'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
			},
		} as IncomingMessage;
		const upgrade = server.listeners('upgrade')[0] as (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
		try {
			const upgrading = upgrade(request, socket, Buffer.alloc(0));
			await subscribing.promise;
			expect(subscribe).toHaveBeenCalledExactlyOnceWith(host);
			expect(stream.listen).not.toHaveBeenCalled();
			expect(write).not.toHaveBeenCalled();

			subscribed.resolve(2);
			await upgrading;
			expect(write).toHaveBeenCalledWith(expect.stringContaining('101 Switching Protocols'));
			expect(stream.listen).toHaveBeenCalledOnce();
		} finally {
			subscribed.resolve(2);
			socket.destroy();
			await service.detach();
		}
	});
});

describe('OpenSearch provider', () => {
	test('boots and shuts down an unused provider without loading OpenSearch', async () => {
		const app = await bootProvider(DI.opensearch, openSearchConfig);
		await app.close();

		expect(mocks.importOpenSearch).not.toHaveBeenCalled();
		expect(mocks.constructOpenSearch).not.toHaveBeenCalled();
		expect(mocks.close).not.toHaveBeenCalled();
	});

	test('loads OpenSearch on first use, shares the client, and closes it at shutdown', async () => {
		const app = await bootProvider(DI.opensearch, openSearchConfig);
		try {
			const provider = app.get<OpenSearchProvider>(DI.opensearch);
			expect(mocks.importOpenSearch).not.toHaveBeenCalled();
			expect(mocks.constructOpenSearch).not.toHaveBeenCalled();

			await Promise.all([provider.search({ index: 'notes' }), provider.search({ index: 'notes' })]);
			await provider.search({ index: 'notes' });

			expect(mocks.importOpenSearch).toHaveBeenCalledOnce();
			expect(mocks.constructOpenSearch).toHaveBeenCalledOnce();
			expect(mocks.search).toHaveBeenCalledTimes(3);
		} finally {
			await app.close();
		}
		expect(mocks.close).toHaveBeenCalledOnce();
	});

	test('restarts initialization after concurrent callers share an initialization failure', async () => {
		const app = await bootProvider(DI.opensearch, openSearchConfig);
		try {
			const provider = app.get<OpenSearchProvider>(DI.opensearch);
			const error = new Error('client initialization failed');
			mocks.constructOpenSearch.mockImplementationOnce(() => { throw error; });

			const attempts = [provider.search({ index: 'notes' }), provider.search({ index: 'notes' })];
			expect(await Promise.allSettled(attempts)).toEqual([
				{ status: 'rejected', reason: error },
				{ status: 'rejected', reason: error },
			]);
			expect(mocks.constructOpenSearch).toHaveBeenCalledOnce();
			expect(mocks.search).not.toHaveBeenCalled();

			await provider.search({ index: 'notes' });
			expect(mocks.constructOpenSearch).toHaveBeenCalledTimes(2);
			expect(mocks.search).toHaveBeenCalledOnce();
		} finally {
			await app.close();
		}
		expect(mocks.close).toHaveBeenCalledOnce();
	});
});
