/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const { loadConfig, newPostgres, postgres, createRedisClient, redis, cleanupFollowNotifications } = vi.hoisted(() => ({
	loadConfig: vi.fn(),
	newPostgres: vi.fn(),
	postgres: { connection: { stream: { destroy: vi.fn() } }, connect: vi.fn(), end: vi.fn(), on: vi.fn(), query: vi.fn() },
	createRedisClient: vi.fn(),
	redis: { connect: vi.fn(), disconnect: vi.fn(), on: vi.fn() },
	cleanupFollowNotifications: vi.fn(),
}));

vi.mock('@/config.js', () => ({ loadConfig }));
vi.mock('@/misc/redis-client.js', () => ({ createRedisClient }));
vi.mock('pg', () => ({
	default: {
		Client: class {
			constructor(options: unknown) {
				newPostgres(options);
				return postgres;
			}
		},
	},
}));
vi.mock('@/cli/cleanup-follow-notifications.js', async importOriginal => ({
	...await importOriginal<typeof import('@/cli/cleanup-follow-notifications.js')>(),
	cleanupFollowNotifications,
}));
const { loadCommandModule, createApplicationContext } = vi.hoisted(() => ({
	loadCommandModule: vi.fn(),
	createApplicationContext: vi.fn(),
}));
vi.mock('@nestjs/core', () => ({ NestFactory: { createApplicationContext } }));
vi.mock('@/NestLogger.js', () => ({ NestLogger: class {} }));
vi.mock('@/cli/CommandModule.js', () => {
	loadCommandModule();
	return { CommandModule: class {} };
});
vi.mock('@/cli/CommandService.js', () => ({ CommandService: class {} }));

const args = ['cleanup-follow-notifications', '--user-id', 'user1', '--cutoff', '2020-01-01T00:00:00Z'];
const options = { userId: 'user1', cutoffMs: Date.parse('2020-01-01T00:00:00Z') };
const summary = { matched: 2, malformed: 1 };

async function invokeCli(input: string[]) {
	const title = process.title;
	const stackLimit = Error.stackTraceLimit;
	const maxListeners = EventEmitter.defaultMaxListeners;
	const argv = process.argv;
	const exitCode = process.exitCode;
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		process.argv = [...argv.slice(0, 2), ...input];
		process.exitCode = undefined;
		await import('@/boot/cli.js');
		return { exitCode: process.exitCode, stdout: log.mock.calls, stderr: error.mock.calls };
	} finally {
		process.title = title;
		Error.stackTraceLimit = stackLimit;
		EventEmitter.defaultMaxListeners = maxListeners;
		process.argv = argv;
		process.exitCode = exitCode;
		log.mockRestore();
		error.mockRestore();
	}
}

describe('cleanup CLI startup', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.resetAllMocks();
		loadCommandModule.mockImplementation(() => {
			throw new Error('The server command module was loaded');
		});
		loadConfig.mockReturnValue({
			db: {
				host: 'primary.example.test',
				port: 5432,
				user: 'user1',
				pass: 'dummy-password',
				db: 'misskey',
				extra: { ssl: { rejectUnauthorized: true }, statement_timeout: 5000 },
			},
			dbReplications: true,
			dbSlaves: [{ host: 'replica.example.test' }],
			redis: { host: 'notifications.example.test', db: 2, keyPrefix: 'test:' },
			redisForSystemQueue: { host: 'queue.example.test' },
		});
		createRedisClient.mockReturnValue(redis);
		cleanupFollowNotifications.mockResolvedValue(summary);
	});

	test('shows help and validates arguments before connecting', async () => {
		const help = await invokeCli(['help']);
		expect(help.stdout.flat()).toContainEqual(expect.stringContaining('cleanup-follow-notifications --user-id'));
		expect(help.exitCode).toBeUndefined();

		vi.resetModules();
		const invalid = await invokeCli(['cleanup-follow-notifications', '--invalid-flag']);
		expect(invalid).toEqual({
			exitCode: 1,
			stdout: [],
			stderr: [['Invalid arguments for cleanup-follow-notifications.']],
		});
		expect(loadConfig).not.toHaveBeenCalled();
		expect(newPostgres).not.toHaveBeenCalled();
		expect(createRedisClient).not.toHaveBeenCalled();
	});

	test('reports remaining counts and exits unsuccessfully if verification fails', async () => {
		const { CleanupFollowNotificationsError } = await import('@/cli/cleanup-follow-notifications.js');
		const counts = { ...summary, deleted: 1, changedOrMissing: 1, remaining: 1, malformedRemaining: 1 };
		cleanupFollowNotifications.mockRejectedValue(new CleanupFollowNotificationsError('Matching notifications remain after apply.', counts));
		await expect(invokeCli(args)).resolves.toEqual({
			exitCode: 1,
			stdout: [[JSON.stringify(counts)]],
			stderr: [['Matching notifications remain after apply.']],
		});
	});

	test('interrupts only the running command and removes its signal handlers', async () => {
		const original = process.listeners('SIGTERM');
		const interrupts = process.listeners('SIGINT');
		cleanupFollowNotifications.mockImplementation(async () => {
			const handler = process.listeners('SIGTERM').find(listener => !original.includes(listener));
			handler?.('SIGTERM');
			return summary;
		});
		await expect(invokeCli(args)).resolves.toEqual({
			exitCode: 1, stdout: [], stderr: [['Follow notification cleanup interrupted.']],
		});
		expect(process.listeners('SIGTERM')).toEqual(original);
		expect(process.listeners('SIGINT')).toEqual(interrupts);
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test('reports a command loading failure without exposing the underlying exception', async () => {
		vi.doMock('@/cli/run-cleanup-follow-notifications.js', () => { throw new Error('dummy configuration'); });
		try {
			await expect(invokeCli(args)).resolves.toEqual({
				exitCode: 1, stdout: [], stderr: [['Follow notification cleanup failed while loading the cleanup command.']],
			});
		} finally {
			vi.doUnmock('@/cli/run-cleanup-follow-notifications.js');
		}
	});

	test('uses only the primary database and notification Redis and returns the cleanup summary', async () => {
		const rows = [{ host: null, hasFollowing: false, hasFollowers: false }];
		postgres.query.mockResolvedValue({ rows });
		cleanupFollowNotifications.mockImplementation(async (client, database, cleanupOptions, signal) => {
			expect(client).toBe(redis);
			expect(cleanupOptions).toEqual(options);
			expect(signal.aborted).toBe(false);
			const query = database.createQueryRunner('master');
			expect(await query.query('SELECT $1', ['user1'])).toEqual(rows);
			await query.release();
			expect(postgres.end).not.toHaveBeenCalled();
			return summary;
		});

		expect(await invokeCli(args)).toEqual({
			exitCode: undefined,
			stdout: [[JSON.stringify(summary)]],
			stderr: [],
		});
		expect(newPostgres).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			host: 'primary.example.test',
			ssl: { rejectUnauthorized: true },
			statement_timeout: 5000,
		}));
		expect(postgres.query).toHaveBeenCalledExactlyOnceWith('SELECT $1', ['user1']);
		expect(createRedisClient).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			host: 'notifications.example.test',
			db: 2,
			keyPrefix: 'test:',
			lazyConnect: true,
		}));
		const [redisOptions] = createRedisClient.mock.calls[0];
		expect(redisOptions.retryStrategy(1)).toBeNull();
		expect(redisOptions.sentinelRetryStrategy(1)).toBeNull();
		expect(redis.disconnect).toHaveBeenCalledOnce();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test('runs the lock, recheck and release on the same primary connection', async () => {
		postgres.query.mockResolvedValue({ rows: [] });
		cleanupFollowNotifications.mockImplementation(async (_client, database) => {
			const runner = database.createQueryRunner('master');
			await runner.startTransaction('READ COMMITTED');
			await runner.query('SELECT 1', []);
			await runner.commitTransaction();
			await runner.startTransaction('READ COMMITTED');
			await runner.rollbackTransaction();
			await runner.release();
			return summary;
		});
		await invokeCli(args);
		expect(postgres.query.mock.calls).toEqual([
			['BEGIN ISOLATION LEVEL READ COMMITTED'], ['SELECT 1', []], ['COMMIT'],
			['BEGIN ISOLATION LEVEL READ COMMITTED'], ['ROLLBACK'],
		]);
		expect(newPostgres).toHaveBeenCalledOnce();
	});

	test.each(['end', 'error'])('cancels pending cleanup on PostgreSQL %s', async event => {
		const observed: boolean[] = [];
		cleanupFollowNotifications.mockImplementation(async (_client, _database, _options, signal: AbortSignal) => {
			const listener = postgres.on.mock.calls.find(([name]) => name === event)?.[1];
			observed.push(signal.aborted);
			listener(new Error('dummy-password'));
			observed.push(signal.aborted);
			signal.throwIfAborted();
			return summary;
		});
		await expect(invokeCli(args)).resolves.toEqual({
			exitCode: 1,
			stdout: [],
			stderr: [['Follow notification cleanup failed while running the cleanup command.']],
		});
		expect(observed).toEqual([false, true]);
		expect(redis.disconnect).toHaveBeenCalledOnce();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test.each(['error', 'end'])('reports uncertain Redis updates on PostgreSQL %s during apply', async event => {
		const { runCleanupFollowNotifications } = await import('@/cli/run-cleanup-follow-notifications.js');
		cleanupFollowNotifications.mockImplementation(async (_client, _database, _options, signal: AbortSignal) => {
			const listener = postgres.on.mock.calls.find(([name]) => name === event)?.[1];
			listener(new Error('dummy-password'));
			expect(signal.aborted).toBe(true);
			// Even an apparent success must not override the lost primary session.
			return summary;
		});
		await expect(runCleanupFollowNotifications({ ...options, backupPath: 'dummy.ndjson' }, new AbortController().signal))
			.rejects.toThrow(/^Primary connection lost during apply\. Redis updates may have completed\. Keep the backup/);
		expect(redis.disconnect).toHaveBeenCalledOnce();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test('waits for a pending mutation on interruption before disconnecting the primary', async () => {
		const { runCleanupFollowNotifications } = await import('@/cli/run-cleanup-follow-notifications.js');
		const controller = new AbortController();
		const reason = new Error('interrupted');
		cleanupFollowNotifications.mockImplementation(async (_client, _database, _options, signal: AbortSignal) => {
			controller.abort(reason);
			expect(postgres.connection.stream.destroy).not.toHaveBeenCalled();
			expect(postgres.end).not.toHaveBeenCalled();
			signal.throwIfAborted();
			return summary;
		});
		await expect(runCleanupFollowNotifications(options, controller.signal)).rejects.toBe(reason);
		expect(redis.disconnect).toHaveBeenCalledOnce();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test('closes both connections and reports a sanitized diagnostic when Redis startup fails', async () => {
		redis.connect.mockRejectedValue(new Error('dummy-password'));
		expect(await invokeCli(args)).toEqual({
			exitCode: 1,
			stdout: [],
			stderr: [['Follow notification cleanup failed while connecting to the notification Redis.']],
		});
		expect(cleanupFollowNotifications).not.toHaveBeenCalled();
		expect(redis.disconnect).toHaveBeenCalledOnce();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test('closes the partially initialized database without opening Redis after a connection failure', async () => {
		postgres.connect.mockRejectedValue(new Error('dummy-password'));
		expect(await invokeCli(args)).toEqual({
			exitCode: 1,
			stdout: [],
			stderr: [['Follow notification cleanup failed while connecting to the database primary.']],
		});
		expect(createRedisClient).not.toHaveBeenCalled();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test('preserves a cleanup error and closes PostgreSQL even when Redis disconnection fails', async () => {
		const { CleanupFollowNotificationsError } = await import('@/cli/cleanup-follow-notifications.js');
		cleanupFollowNotifications.mockRejectedValue(new CleanupFollowNotificationsError('The target must be an existing local account.'));
		redis.disconnect.mockImplementation(() => {
			throw new Error('dummy-password');
		});
		expect(await invokeCli(args)).toEqual({
			exitCode: 1,
			stdout: [],
			stderr: [['The target must be an existing local account.']],
		});
		expect(redis.disconnect).toHaveBeenCalledOnce();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test('returns an error if closing the connection fails after the scan', async () => {
		postgres.end.mockRejectedValue(new Error('dummy-password'));
		await expect(invokeCli(args)).resolves.toEqual({
			exitCode: 1, stdout: [], stderr: [['Follow notification cleanup failed while closing the cleanup connections.']],
		});
		expect(redis.disconnect).toHaveBeenCalledOnce();
	});

	test('caps disabled or excessive database timeouts and preserves shorter ones', async () => {
		const { runCleanupFollowNotifications } = await import('@/cli/run-cleanup-follow-notifications.js');
		const config = loadConfig();
		loadConfig.mockReturnValue({ ...config, db: { ...config.db, extra: {
			connectionTimeoutMillis: '0', query_timeout: '90000', statement_timeout: '5000',
		} } });
		await runCleanupFollowNotifications(options, new AbortController().signal);
		expect(newPostgres).toHaveBeenCalledWith(expect.objectContaining({
			connectionTimeoutMillis: 10000, query_timeout: 10000, statement_timeout: 5000,
		}));
		expect(postgres.connection.stream.destroy).not.toHaveBeenCalled();
	});

	test('cancels PostgreSQL startup before opening Redis', async () => {
		const { runCleanupFollowNotifications } = await import('@/cli/run-cleanup-follow-notifications.js');
		const controller = new AbortController();
		const pending = Promise.withResolvers<void>();
		const reason = new Error('interrupted');
		postgres.connect.mockImplementation(() => {
			controller.abort(reason);
			return pending.promise;
		});
		postgres.connection.stream.destroy.mockImplementation(() => pending.reject(reason));
		await expect(runCleanupFollowNotifications(options, controller.signal)).rejects.toBe(reason);
		expect(postgres.connection.stream.destroy).toHaveBeenCalledOnce();
		expect(createRedisClient).not.toHaveBeenCalled();
		expect(postgres.end).toHaveBeenCalledOnce();
	});

	test.each(['timeout', 'interrupt'])('destroys a database socket that does not close on %s', async mode => {
		const { runCleanupFollowNotifications } = await import('@/cli/run-cleanup-follow-notifications.js');
		const controller = new AbortController();
		const closing = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		postgres.end.mockImplementation(() => {
			closing.resolve();
			return closed.promise;
		});
		postgres.connection.stream.destroy.mockImplementation(() => closed.resolve());
		vi.useFakeTimers();
		try {
			const result = runCleanupFollowNotifications(options, controller.signal);
			await closing.promise;
			expect(postgres.connection.stream.destroy).not.toHaveBeenCalled();
			if (mode === 'interrupt') controller.abort();
			else await vi.advanceTimersByTimeAsync(10000);
			expect(postgres.connection.stream.destroy).toHaveBeenCalledOnce();
			await expect(result).resolves.toEqual(summary);
			expect(vi.getTimerCount()).toBe(0);
			expect(redis.disconnect).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	test('disconnects Redis once if interrupted during its startup', async () => {
		const { runCleanupFollowNotifications } = await import('@/cli/run-cleanup-follow-notifications.js');
		const controller = new AbortController();
		const reason = new Error('interrupted');
		const connection = Promise.withResolvers<void>();
		redis.connect.mockImplementation(() => {
			controller.abort(reason);
			return connection.promise;
		});
		redis.disconnect.mockImplementation(() => connection.reject(controller.signal.reason));

		await expect(runCleanupFollowNotifications(options, controller.signal)).rejects.toBe(reason);
		expect(cleanupFollowNotifications).not.toHaveBeenCalled();
		expect(redis.disconnect).toHaveBeenCalledOnce();
		expect(postgres.end).toHaveBeenCalledOnce();
	});
});

describe('existing CLI commands', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.resetAllMocks();
	});

	test('rejects an unknown command without connecting', async () => {
		const result = await invokeCli(['unknown-command']);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContainEqual(['Unrecognized command: unknown-command']);
		expect(loadConfig).not.toHaveBeenCalled();
	});

	test.each(['ping', 'reset-captcha'])('uses the existing command service for %s', async command => {
		const service = { ping: vi.fn(), resetCaptcha: vi.fn() };
		const get = vi.fn().mockReturnValue(service);
		createApplicationContext.mockResolvedValue({ get });
		const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('test exit'); });
		try {
			await expect(invokeCli([command])).rejects.toThrow('test exit');
			expect(exit).toHaveBeenCalledExactlyOnceWith(0);
			expect(createApplicationContext).toHaveBeenCalledOnce();
			expect(service.ping).toHaveBeenCalledTimes(command === 'ping' ? 1 : 0);
			expect(service.resetCaptcha).toHaveBeenCalledTimes(command === 'reset-captcha' ? 1 : 0);
			expect(cleanupFollowNotifications).not.toHaveBeenCalled();
		} finally {
			exit.mockRestore();
		}
	});
});
