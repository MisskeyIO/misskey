/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { isDeepStrictEqual } from 'node:util';
import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import * as Bull from 'bullmq';
import { Redis } from 'ioredis';
import { DI } from '@/di-symbols.js';
import type { Config, RedisOptionsSource } from '@/config.js';
import { QUEUE, baseQueueOptions, formatQueueName } from '@/queue/const.js';
import { allSettled } from '@/misc/promise-tracker.js';
import { Queues } from '@/misc/queues.js';
import {
	DeliverJobData,
	EndedPollNotificationJobData,
	InboxJobData,
	RelationshipJobData,
	UserWebhookDeliverJobData,
	SystemWebhookDeliverJobData,
	PostScheduledNoteJobData,
} from '@/queue/types.js';
import type { Provider } from '@nestjs/common';

export type SystemQueue = Bull.Queue<Record<string, unknown>>;
export type EndedPollNotificationQueue = Bull.Queue<EndedPollNotificationJobData>;
export type PostScheduledNoteQueue = Bull.Queue<PostScheduledNoteJobData>;
export type DeliverQueue = Queues<DeliverJobData>;
export type InboxQueue = Queues<InboxJobData>;
export type DbQueue = Bull.Queue;
export type RelationshipQueue = Queues<RelationshipJobData>;
export type ObjectStorageQueue = Bull.Queue;
export type UserWebhookDeliverQueue = Bull.Queue<UserWebhookDeliverJobData>;
export type SystemWebhookDeliverQueue = Bull.Queue<SystemWebhookDeliverJobData>;

// Preserve the retry defaults BullMQ uses when it constructs the client itself.
function queueRetryStrategy(times: number): number {
	return Math.max(Math.min(Math.exp(times), 20000), 1000);
}

type ProducerConnectionKey = Omit<Bull.RedisOptions, 'tls'> & { tls?: Bull.RedisOptions['tls'] | true };

function producerConnectionKey(options: Bull.RedisOptions): ProducerConnectionKey {
	const { url, ...redisOptions } = options;
	const key: ProducerConnectionKey = {
		port: 6379,
		db: 0,
		family: 0,
		keyPrefix: '',
		enableAutoPipelining: false,
		autoPipeliningIgnoredCommands: [],
		...Object.fromEntries(Object.entries<unknown>(redisOptions).filter(([, value]) => value !== undefined)),
	};
	if (!url) return key;

	// Compare ordinary Redis URLs by their effective options. Preserve the literal
	// URL for other formats or query parameters that ioredis interprets itself.
	if (!/^rediss?:\/\//.test(url) || !URL.canParse(url)) return { ...key, url };
	const parsed = new URL(url);
	if (parsed.search || !/^(?:\/\d*)?$/.test(parsed.pathname)) return { ...key, url };

	key.host = parsed.hostname.replace(/^\[(.*)\]$/, '$1') || key.host;
	if (parsed.port) key.port = Number.parseInt(parsed.port, 10);
	if (parsed.pathname.length > 1) key.db = Number.parseInt(parsed.pathname.slice(1), 10);
	if (parsed.username || parsed.password) {
		key.username = decodeURIComponent(parsed.username);
		key.password = decodeURIComponent(parsed.password);
	}
	if (parsed.protocol === 'rediss:' && options.tls === undefined) key.tls = true;
	return key;
}

class ProducerRedisConnection extends Bull.RedisConnection {
	public override emit(event: string | symbol, ...args: unknown[]): boolean {
		// BullMQ removes the error listeners on close. Its pending initialization
		// can still reject when the shared Redis client disconnects afterward.
		if (event === 'error' && this.status === 'closed') return false;
		return super.emit(event, ...args);
	}
}

// Nest probes factory results for promises and lifecycle hooks before a queue is used.
const nestProbeProperties = new Set([
	'then',
	'onModuleInit',
	'onApplicationBootstrap',
	'onModuleDestroy',
	'beforeApplicationShutdown',
	'onApplicationShutdown',
]);

function lazyQueue(name: string, create: () => Bull.Queue): Bull.Queue {
	let queue: Bull.Queue | undefined;
	let closing: Promise<void> | undefined;
	const close = () => closing ??= queue?.close() ?? Promise.resolve();

	return new Proxy(Object.create(Bull.Queue.prototype) as Bull.Queue, {
		get(target, property) {
			if (property === 'close') return close;
			if (property === 'name') return name;
			if (typeof property === 'symbol' || property === 'constructor'
				|| nestProbeProperties.has(property)) return Reflect.get(target, property);
			if (!queue && closing) throw new Error(`Queue ${name} is closed`);
			queue ??= create();
			const value = Reflect.get(queue, property);
			return typeof value === 'function' ? value.bind(queue) : value;
		},
	});
}

class QueueConnections {
	private readonly clients: { key: ProducerConnectionKey; client: Redis }[] = [];
	private readonly deferProducers = process.env.MK_ONLY_STREAMING === 'true' || process.env.MK_ONLY_QUEUE === 'true';

	public createQueue(name: string, config: RedisOptionsSource, queueOptions: Partial<Bull.QueueOptions>, queueName = name): Bull.Queue {
		const create = () => this.connectQueue(name, config, queueOptions, queueName);
		return this.deferProducers ? lazyQueue(queueName, create) : create();
	}

	private connectQueue(name: string, config: RedisOptionsSource, queueOptions: Partial<Bull.QueueOptions>, queueName: string): Bull.Queue {
		const { connection, ...options } = baseQueueOptions(config, queueOptions, name);
		const redisOptionsWithDefaults = { host: '127.0.0.1', port: 6379, retryStrategy: queueRetryStrategy, ...connection };
		const { url, ...redisOptions } = redisOptionsWithDefaults;
		const key = producerConnectionKey(redisOptionsWithDefaults);
		const secureContext = key.tls && key.tls !== true ? key.tls.secureContext : undefined;
		let client = this.clients.find(({ key: other }) =>
			(other.tls && other.tls !== true ? other.tls.secureContext : undefined) === secureContext && isDeepStrictEqual(other, key),
		)?.client;
		if (!client) {
			client = url ? new Redis(url, redisOptions) : new Redis(redisOptions);
			this.clients.push({ key, client });
		}
		return new Bull.Queue(queueName, { ...options, connection: client }, ProducerRedisConnection);
	}

	public async close(): Promise<void> {
		await Promise.all(this.clients.splice(0).map(async ({ client }) => {
			if (client.status === 'ready') {
				try {
					await client.quit();
					return;
				} catch {
					// Fall back to disconnect if the connection went away during QUIT.
				}
			}
			client.disconnect();
		}));
	}
}

const $system: Provider = {
	provide: 'queue:system',
	useFactory: (config: Config, connections: QueueConnections) => connections.createQueue(QUEUE.SYSTEM, config.redisForSystemQueue, config.bullmqQueueOptions),
	inject: [DI.config, QueueConnections],
};

const $endedPollNotification: Provider = {
	provide: 'queue:endedPollNotification',
	useFactory: (config: Config, connections: QueueConnections) => connections.createQueue(QUEUE.ENDED_POLL_NOTIFICATION, config.redisForEndedPollNotificationQueue, config.bullmqQueueOptions),
	inject: [DI.config, QueueConnections],
};

const $postScheduledNote: Provider = {
	provide: 'queue:postScheduledNote',
	useFactory: (config: Config, connections: QueueConnections) => connections.createQueue(QUEUE.POST_SCHEDULED_NOTE, config.redisForSystemQueue, config.bullmqQueueOptions),
	inject: [DI.config, QueueConnections],
};

const $deliver: Provider = {
	provide: 'queue:deliver',
	useFactory: (config: Config, connections: QueueConnections) => createQueues(QUEUE.DELIVER, config.redisForDeliverQueues, config.bullmqQueueOptions, connections),
	inject: [DI.config, QueueConnections],
};

const $inbox: Provider = {
	provide: 'queue:inbox',
	useFactory: (config: Config, connections: QueueConnections) => createQueues(QUEUE.INBOX, config.redisForInboxQueues, config.bullmqQueueOptions, connections),
	inject: [DI.config, QueueConnections],
};

const $db: Provider = {
	provide: 'queue:db',
	useFactory: (config: Config, connections: QueueConnections) => connections.createQueue(QUEUE.DB, config.redisForDbQueue, config.bullmqQueueOptions),
	inject: [DI.config, QueueConnections],
};

const $relationship: Provider = {
	provide: 'queue:relationship',
	useFactory: (config: Config, connections: QueueConnections) => createQueues(QUEUE.RELATIONSHIP, config.redisForRelationshipQueues, config.bullmqQueueOptions, connections),
	inject: [DI.config, QueueConnections],
};

const $objectStorage: Provider = {
	provide: 'queue:objectStorage',
	useFactory: (config: Config, connections: QueueConnections) => connections.createQueue(QUEUE.OBJECT_STORAGE, config.redisForObjectStorageQueue, config.bullmqQueueOptions),
	inject: [DI.config, QueueConnections],
};

const $userWebhookDeliver: Provider = {
	provide: 'queue:userWebhookDeliver',
	useFactory: (config: Config, connections: QueueConnections) => connections.createQueue(QUEUE.USER_WEBHOOK_DELIVER, config.redisForWebhookDeliverQueue, config.bullmqQueueOptions),
	inject: [DI.config, QueueConnections],
};

const $systemWebhookDeliver: Provider = {
	provide: 'queue:systemWebhookDeliver',
	useFactory: (config: Config, connections: QueueConnections) => connections.createQueue(QUEUE.SYSTEM_WEBHOOK_DELIVER, config.redisForWebhookDeliverQueue, config.bullmqQueueOptions),
	inject: [DI.config, QueueConnections],
};

function createQueues(name: typeof QUEUE[keyof typeof QUEUE], config: RedisOptionsSource[], queueOptions: Partial<Bull.QueueOptions>, connections: QueueConnections): Queues {
	return new Queues(config.map(queueConfig => connections.createQueue(name, queueConfig, queueOptions, formatQueueName(queueConfig, name))));
}

@Module({
	imports: [
	],
	providers: [
		QueueConnections,
		$system,
		$endedPollNotification,
		$postScheduledNote,
		$deliver,
		$inbox,
		$db,
		$relationship,
		$objectStorage,
		$userWebhookDeliver,
		$systemWebhookDeliver,
	],
	exports: [
		$system,
		$endedPollNotification,
		$postScheduledNote,
		$deliver,
		$inbox,
		$db,
		$relationship,
		$objectStorage,
		$userWebhookDeliver,
		$systemWebhookDeliver,
	],
})
export class QueueModule implements OnApplicationShutdown {
	private disposing?: Promise<void>;

	constructor(
		@Inject(QueueConnections) private readonly connections: QueueConnections,
		@Inject('queue:system') public systemQueue: SystemQueue,
		@Inject('queue:endedPollNotification') public endedPollNotificationQueue: EndedPollNotificationQueue,
		@Inject('queue:postScheduledNote') public postScheduledNoteQueue: PostScheduledNoteQueue,
		@Inject('queue:deliver') public deliverQueue: DeliverQueue,
		@Inject('queue:inbox') public inboxQueue: InboxQueue,
		@Inject('queue:db') public dbQueue: DbQueue,
		@Inject('queue:relationship') public relationshipQueue: RelationshipQueue,
		@Inject('queue:objectStorage') public objectStorageQueue: ObjectStorageQueue,
		@Inject('queue:userWebhookDeliver') public userWebhookDeliverQueue: UserWebhookDeliverQueue,
		@Inject('queue:systemWebhookDeliver') public systemWebhookDeliverQueue: SystemWebhookDeliverQueue,
	) {}

	public dispose(): Promise<void> {
		return this.disposing ??= this.closeQueues();
	}

	private async closeQueues(): Promise<void> {
		// Wait for all potential queue jobs
		await allSettled();
		// And then close all queues
		const results = await Promise.allSettled([
			this.systemQueue.close(),
			this.endedPollNotificationQueue.close(),
			this.postScheduledNoteQueue.close(),
			this.deliverQueue.close(),
			this.inboxQueue.close(),
			this.dbQueue.close(),
			this.relationshipQueue.close(),
			this.objectStorageQueue.close(),
			this.userWebhookDeliverQueue.close(),
			this.systemWebhookDeliverQueue.close(),
		]);
		await this.connections.close();
		const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
		if (errors.length) throw new AggregateError(errors, 'Failed to close BullMQ producer queues');
	}

	async onApplicationShutdown(): Promise<void> {
		await this.dispose();
	}
}
