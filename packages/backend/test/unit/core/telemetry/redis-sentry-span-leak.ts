/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { Redis } from 'ioredis';
import * as Sentry from '@sentry/node';
import { Queue } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { initTelemetry, shutdownTelemetry } from '@/core/telemetry/telemetry-registry.js';
import { createRedisClient, withDetachedRedisConnector } from '@/misc/redis-client.js';
import { baseQueueOptions, QUEUE } from '@/queue/const.js';
import type { RedisOptionsSource } from '@/config.js';
import type { Span } from '@sentry/node';
import type { RedisOptions } from 'ioredis';
import type { Server, Socket } from 'node:net';

const childSpanCount = 250;
const channel = 'test';
const message = '*3\r\n$7\r\nmessage\r\n$4\r\ntest\r\n$5\r\nhello\r\n';

// This fixture only receives ASCII bulk strings without embedded CRLF.
function parseCommand(pending: string) {
	const lines = pending.split('\r\n');
	if (lines.length === 1) return undefined;
	const header = lines[0];
	const argumentCount = Number(header.slice(1));
	if (!/^\*[1-9]\d*$/.test(header) || !Number.isSafeInteger(argumentCount)) {
		throw new Error(`Invalid RESP array header: ${header}`);
	}
	const frameLines = 1 + 2 * argumentCount;
	if (lines.length <= frameLines) return undefined;
	return {
		args: lines.slice(1, frameLines).filter((_, index) => index % 2 === 1),
		rest: lines.slice(frameLines).join('\r\n'),
	};
}

function countChildren(span: Span) {
	// Inspect the strong references directly, including unsampled spans.
	return (span as Span & { _sentryChildSpans?: Set<Span> })._sentryChildSpans?.size ?? 0;
}

function observeMessage(subscriber: Redis, socket: Socket) {
	const observation = new Promise<Span | undefined>(resolve => {
		subscriber.once('message', () => {
			const active = Sentry.getActiveSpan();
			for (let i = 0; i < childSpanCount; i++) {
				Sentry.startSpan({ name: 'fanout' }, () => {});
			}
			resolve(active);
		});
	});
	socket.write(message);
	return observation;
}

describe('Redis PubSub Sentry span retention', () => {
	const sockets = new Set<Socket>();
	const subscriptions = new EventEmitter();
	const connectSpans: Span[] = [];
	const clients: Redis[] = [];
	let server: Server;
	let port: number;
	let redisOptions: RedisOptions & RedisOptionsSource;
	let sentinelOptions: RedisOptions;
	let sentryClient: NonNullable<ReturnType<typeof Sentry.getClient>>;
	let removeSpanListener: (() => void) | undefined;

	beforeAll(async () => {
		await initTelemetry({
			sentryForBackend: {
				enableNodeProfiling: false,
				options: {
					dsn: 'https://public@example.invalid/1',
					defaultIntegrations: [Sentry.redisIntegration()],
					tracesSampleRate: 1,
					transport: () => ({
						send: () => Promise.resolve({ statusCode: 200 }),
						flush: () => Promise.resolve(true),
					}),
				},
			},
		});

		const client = Sentry.getClient();
		if (!client) throw new Error('Sentry was not initialized');
		sentryClient = client;
		removeSpanListener = client.on('spanStart', span => {
			if (Sentry.spanToJSON(span).description === 'redis-connect') connectSpans.push(span);
		});
	});

	beforeEach(async () => {
		connectSpans.length = 0;
		server = createServer(socket => {
			sockets.add(socket);
			socket.once('close', () => sockets.delete(socket));
			let pending = '';
			socket.setEncoding('ascii');
			socket.on('data', (chunk: string) => {
				pending += chunk;
				while (pending.length > 0) {
					const command = parseCommand(pending);
					if (!command) return;
					const { args } = command;
					pending = command.rest;

					switch (args[0].toLowerCase()) {
						case 'subscribe': {
							const topic = args[1];
							socket.write(`*3\r\n$9\r\nsubscribe\r\n$${topic.length}\r\n${topic}\r\n:1\r\n`);
							subscriptions.emit(topic, socket);
							break;
						}
						case 'ping':
							socket.write('+PONG\r\n');
							break;
						case 'sentinel': {
							const portString = String(port);
							socket.write(`*2\r\n$9\r\n127.0.0.1\r\n$${portString.length}\r\n${portString}\r\n`);
							break;
						}
						default:
							socket.write('+OK\r\n');
					}
				}
			});
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const address = server.address();
		if (typeof address !== 'object' || address === null) throw new Error('Expected a TCP address');
		port = address.port;
		redisOptions = {
			host: '127.0.0.1',
			port,
			pass: '',
			lazyConnect: true,
			enableReadyCheck: false,
			disableClientInfo: true,
			retryStrategy: attempts => attempts === 1 ? 1 : null,
		};
		const sentinelEndpoint = { host: redisOptions.host, port };
		sentinelOptions = {
			...redisOptions,
			// The iterator advances to the second endpoint on reconnect.
			sentinels: [sentinelEndpoint, sentinelEndpoint],
			name: 'test-master',
			updateSentinels: false,
		};
	});

	afterEach(async () => {
		for (const client of clients.splice(0)) client.disconnect();
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
		});
	});

	afterAll(async () => {
		removeSpanListener?.();
		await shutdownTelemetry();
	});

	async function subscribe(subscriber: Redis, tracesSampleRate: number) {
		clients.push(subscriber);
		sentryClient.getOptions().tracesSampleRate = tracesSampleRate;
		await subscriber.connect();
		const subscribed = once(subscriptions, channel).then(([socket]) => socket as Socket);
		await subscriber.subscribe(channel);
		return subscribed;
	}

	test.each([0, 1])('plain ioredis retains redis-connect descendants at sample rate %s', async rate => {
		const subscriber = new Redis(redisOptions);
		const socket = await subscribe(subscriber, rate);
		expect(connectSpans).toHaveLength(1);
		const [connectSpan] = connectSpans;
		expect(connectSpan.spanContext().traceFlags).toBe(rate === 1 ? 1 : 0);
		expect(Sentry.spanToJSON(connectSpan).timestamp).toEqual(expect.any(Number));
		expect(countChildren(connectSpan)).toBe(0);

		expect(await observeMessage(subscriber, socket)).toBe(connectSpan);
		expect(countChildren(connectSpan)).toBe(childSpanCount);
	}, 5000);

	test.each([
		{ rate: 0, sentinel: false },
		{ rate: 1, sentinel: false },
		{ rate: 0, sentinel: true },
		{ rate: 1, sentinel: true },
	])('detaches initial and reconnected sockets at sample rate $rate (Sentinel: $sentinel)', async ({ rate, sentinel }) => {
		const subscriber = createRedisClient(sentinel ? sentinelOptions : redisOptions);
		// Sentinel discovery opens its own traced connection alongside the data socket.
		const spansPerConnection = sentinel ? 2 : 1;
		const firstSocket = await subscribe(subscriber, rate);
		expect(connectSpans).toHaveLength(spansPerConnection);
		const traceFlags = rate === 1 ? 1 : 0;
		expect(connectSpans.map(span => span.spanContext().traceFlags)).toContain(traceFlags);
		const initialSpans = new Set(connectSpans);
		const initialCounts = connectSpans.map(countChildren);
		expect(await observeMessage(subscriber, firstSocket)).toBeUndefined();
		expect(connectSpans.map(countChildren)).toEqual(initialCounts);

		const reconnected = once(subscriptions, channel);
		firstSocket.destroy();
		const [nextSocket] = (await reconnected) as [Socket];
		expect(nextSocket).not.toBe(firstSocket);
		expect(connectSpans).toHaveLength(spansPerConnection * 2);
		expect(connectSpans.filter(span => !initialSpans.has(span)).map(span => span.spanContext().traceFlags)).toContain(traceFlags);
		const reconnectCounts = connectSpans.map(countChildren);
		expect(await observeMessage(subscriber, nextSocket)).toBeUndefined();
		expect(connectSpans.map(countChildren)).toEqual(reconnectCounts);
	}, 5000);

	test('forwards Sentinel failover subscription and reconnect events', async () => {
		const client = createRedisClient({
			...sentinelOptions,
			failoverDetector: true,
			sentinelMaxConnections: 1,
			sentinelReconnectStrategy: attempts => attempts === 1 ? 1 : null,
		});
		clients.push(client);
		const failoverSubscribed = once(client, 'failoverSubscribed');
		const subscribed = once(subscriptions, '+switch-master');
		await client.connect();
		const [socket] = (await subscribed) as [Socket];
		await expect(failoverSubscribed).resolves.toEqual([undefined]);

		const reconnecting = once(client, 'sentinelReconnecting');
		const resubscribed = once(subscriptions, '+switch-master');
		socket.destroy();
		await expect(reconnecting).resolves.toEqual([undefined]);
		const [nextSocket] = await resubscribed;
		expect(nextSocket).not.toBe(socket);
	}, 5000);

	test('duplicate uses the connector for the overridden Redis topology', async () => {
		const standalone = createRedisClient(redisOptions);
		clients.push(standalone);
		const sentinel = standalone.duplicate(sentinelOptions);
		clients.push(sentinel);
		// @ts-expect-error ioredis accepts null at runtime to remove the Sentinel options.
		const standaloneAgain = sentinel.duplicate({ sentinels: null });
		clients.push(standaloneAgain);

		expect(sentinel['connector'].constructor.name).toBe('DetachedSentinelConnector');
		expect(standaloneAgain['connector'].constructor.name).toBe('DetachedStandaloneConnector');
		for (const client of [sentinel, standaloneAgain]) {
			await client.connect();
			expect(await client.ping()).toBe('PONG');
		}
	}, 5000);

	test('passes the connector to BullMQ and preserves custom connectors', async () => {
		const { Connector } = withDetachedRedisConnector(redisOptions);
		const options = { ...redisOptions, Connector };
		expect(withDetachedRedisConnector(options)).toBe(options);
		const queue = new Queue('test', baseQueueOptions(redisOptions, {
			skipVersionCheck: true,
			skipMetasUpdate: true,
		}, QUEUE.SYSTEM));
		try {
			const client = await queue.waitUntilReady();
			expect(client.options.Connector).toBe(Connector);
		} finally {
			await queue.close();
		}
	}, 5000);

	test('keeps Redis connect and command spans under the caller span', async () => {
		sentryClient.getOptions().tracesSampleRate = 1;
		const client = createRedisClient(redisOptions);
		clients.push(client);
		await Sentry.startSpan({ name: 'request' }, async parent => {
			await client.connect();
			expect(await client.ping()).toBe('PONG');

			const redisSpans = Sentry.getSpanDescendants(parent).slice(1).map(Sentry.spanToJSON);
			expect(redisSpans).toHaveLength(2);
			for (const name of ['redis-connect', 'redis-ping']) {
				expect(redisSpans).toContainEqual(expect.objectContaining({
					description: name,
					parent_span_id: parent.spanContext().spanId,
					timestamp: expect.any(Number),
				}));
			}
		});
	}, 5000);
});
