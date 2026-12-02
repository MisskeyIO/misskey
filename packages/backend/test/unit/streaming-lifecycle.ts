/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { ok } from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { Duplex } from 'node:stream';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';
import Connection from '@/server/api/stream/Connection.js';
import { AdminChannel } from '@/server/api/stream/channels/admin.js';
import { DriveChannel } from '@/server/api/stream/channels/drive.js';
import { MainChannel } from '@/server/api/stream/channels/main.js';
import { QueueStatsChannel } from '@/server/api/stream/channels/queue-stats.js';
import { UserListChannel } from '@/server/api/stream/channels/user-list.js';
import type { QueueStatsService } from '@/daemons/QueueStatsService.js';
import type { IncomingMessage } from 'node:http';

const user = { id: 'user' } as NonNullable<Connection['user']>;

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('StreamingApiServerService', () => {
	let service: StreamingApiServerService;
	let socket: Duplex;

	function setupUpgrade() {
		const server = createServer();
		const redis = new EventEmitter();
		const authenticate = vi.fn(async () => [user, null]);
		const started = Promise.withResolvers<void>();
		let fetchInterval: NodeJS.Timeout;
		const stream = {
			init: vi.fn(async () => {
				fetchInterval = setInterval(() => {}, 10_000);
			}),
			listen: vi.fn(async (_ev: EventEmitter, _ws: WebSocket) => {}),
			dispose: vi.fn(() => clearInterval(fetchInterval)),
		};
		const create = vi.fn(async () => stream);
		const updateLastActiveDate = vi.fn();
		service = new StreamingApiServerService(
			redis as never,
			{ create, registerRequestByContextId: vi.fn() } as never,
			{ authenticate } as never,
			{ updateLastActiveDate } as never,
		);
		service.attach(server);

		const responses: string[] = [];
		socket = new Duplex({
			read() {},
			write(chunk: Buffer, _encoding, callback) {
				responses.push(chunk.toString());
				callback();
			},
		});
		const upgrade = (key?: string): Promise<void> => {
			const request = {
				url: '/streaming',
				method: 'GET',
				headers: {
					host: 'localhost',
					upgrade: 'websocket',
					'sec-websocket-version': '13',
					'sec-websocket-key': key,
				},
			} as IncomingMessage;
			const handler = server.listeners('upgrade')[0] as (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
			return handler(request, socket, Buffer.alloc(0));
		};
		const publish = () => redis.emit('message', 'misskey', JSON.stringify({ channel: 'broadcast', message: 'test' }));

		return { authenticate, create, stream, started, responses, upgrade, publish, updateLastActiveDate };
	}

	async function closeSocket() {
		const closed = once(socket, 'close');
		socket.destroy();
		await closed;
	}

	afterEach(async () => {
		socket.destroy();
		await service.detach();
	});

	test('skips stream creation when the socket closes during authentication', async () => {
		const { authenticate, create, responses, upgrade } = setupUpgrade();
		const auth = Promise.withResolvers<(typeof user | null)[]>();
		authenticate.mockReturnValueOnce(auth.promise);
		const pending = upgrade();
		await closeSocket();
		auth.resolve([user, null]);
		await pending;
		expect(create).not.toHaveBeenCalled();
		expect(responses).toEqual([]);
	});

	test('disposes a stream created after the socket closes', async () => {
		const { create, stream, started, upgrade } = setupUpgrade();
		const creation = Promise.withResolvers<typeof stream>();
		create.mockImplementationOnce(() => {
			started.resolve();
			return creation.promise;
		});
		const pending = upgrade();
		await started.promise;
		await closeSocket();
		creation.resolve(stream);
		await pending;
		expect(stream.init).not.toHaveBeenCalled();
		expect(stream.dispose).toHaveBeenCalledOnce();
	});

	test('clears the fetch timer when the socket closes during stream initialization', async () => {
		const { stream, started, responses, upgrade } = setupUpgrade();
		const finish = Promise.withResolvers<void>();
		const init = stream.init.getMockImplementation();
		ok(init);
		stream.init.mockImplementationOnce(async () => {
			await init();
			started.resolve();
			await finish.promise;
		});
		const pending = upgrade();
		await started.promise;
		expect(vi.getTimerCount()).toBe(2);
		await closeSocket();
		finish.resolve();
		await pending;
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(stream.listen).not.toHaveBeenCalled();
		expect(responses).toEqual([]);
		// Only the service-wide connection check remains.
		expect(vi.getTimerCount()).toBe(1);
		await service.detach();
		expect(vi.getTimerCount()).toBe(0);
	});

	test('disposes the stream when ws rejects a handshake with a missing key', async () => {
		const { stream, responses, upgrade } = setupUpgrade();
		await upgrade();
		expect(responses[0]).toMatch(/^HTTP\/1\.1 400 Bad Request/);
		expect(stream.init).toHaveBeenCalledOnce();
		expect(stream.listen).not.toHaveBeenCalled();
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(1);
	});

	test('returns 500 and destroys the socket when stream initialization rejects', async () => {
		const { stream, responses, upgrade } = setupUpgrade();
		const init = stream.init.getMockImplementation();
		ok(init);
		stream.init.mockImplementationOnce(async () => {
			await init();
			throw new Error('init failed');
		});
		await expect(upgrade()).resolves.toBeUndefined();
		expect(responses).toEqual(['HTTP/1.1 500 Internal Server Error\r\n\r\n']);
		expect(socket.destroyed).toBe(true);
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(stream.listen).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(1);
	});

	test('skips listen if the WebSocket is already closing', async () => {
		const { stream, upgrade, updateLastActiveDate } = setupUpgrade();
		vi.spyOn(WebSocket.prototype, 'readyState', 'get').mockReturnValueOnce(WebSocket.CLOSING);
		await upgrade('dGhlIHNhbXBsZSBub25jZQ==');
		expect(stream.listen).not.toHaveBeenCalled();
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(updateLastActiveDate).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(1);
	});

	test('terminates the WebSocket when listen rejects', async () => {
		const { stream, upgrade, updateLastActiveDate } = setupUpgrade();
		stream.listen.mockRejectedValueOnce(new Error('listen failed'));
		await upgrade('dGhlIHNhbXBsZSBub25jZQ==');
		expect(socket.destroyed).toBe(true);
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(updateLastActiveDate).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(1);
	});

	test('clears timers and stops tracking pongs after a normal close', async () => {
		const { stream, upgrade, updateLastActiveDate } = setupUpgrade();
		await upgrade('dGhlIHNhbXBsZSBub25jZQ==');
		const [, ws] = stream.listen.mock.calls[0];
		expect(updateLastActiveDate).toHaveBeenCalledExactlyOnceWith(user);
		expect(vi.getTimerCount()).toBe(3);

		await closeSocket();
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(1);
		const ping = vi.spyOn(ws, 'ping');
		ws.emit('pong');
		vi.advanceTimersByTime(60_000);
		expect(ping).not.toHaveBeenCalled();
	});

	test.each(['close', 'closing'] as const)('cleans up when the WebSocket enters %s during listen', async (state) => {
		const { stream, upgrade, publish, updateLastActiveDate } = setupUpgrade();
		const finish = Promise.withResolvers<void>();
		stream.listen.mockReturnValueOnce(finish.promise);
		await upgrade('dGhlIHNhbXBsZSBub25jZQ==');
		expect(stream.listen).toHaveBeenCalledOnce();
		const [subscriber, ws] = stream.listen.mock.calls[0];
		const receive = vi.fn();
		subscriber.on('broadcast', receive);
		publish();
		expect(receive).toHaveBeenCalledOnce();

		if (state === 'close') {
			await closeSocket();
			expect(stream.dispose).toHaveBeenCalledOnce();
			expect(subscriber.listenerCount('broadcast')).toBe(0);
		} else {
			ws.close();
			expect(ws.readyState).toBe(WebSocket.CLOSING);
		}
		finish.resolve();
		await finish.promise;
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(ws.listenerCount('pong')).toBe(0);
		expect(updateLastActiveDate).not.toHaveBeenCalled();

		subscriber.on('broadcast', receive);
		publish();
		expect(receive).toHaveBeenCalledOnce();
		const ping = vi.spyOn(ws, 'ping');
		if (state === 'closing') {
			const closed = once(ws, 'close');
			ws.terminate();
			await closed;
		}
		vi.advanceTimersByTime(60_000);
		expect(ping).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(1);
	});
});

function setupConnection() {
	const moduleRef = {
		create: vi.fn(),
		registerRequestByContextId: vi.fn(),
	};
	const userProfileCache = { fetch: vi.fn(async (): Promise<{ mutedInstances: string[] }> => ({ mutedInstances: [] })) };
	const emptyCache = { fetch: vi.fn(async () => new Set<string>()) };
	const roleService = { isModerator: vi.fn(async () => false) };
	const connection = new Connection(
		moduleRef as never,
		{} as never,
		{
			userProfileCache,
			userFollowingsCache: { fetch: vi.fn(async () => ({})) },
			userMutingsCache: emptyCache,
			userBlockedCache: emptyCache,
			renoteMutingsCache: emptyCache,
		} as never,
		roleService as never,
		{ userFollowingChannelsCache: emptyCache } as never,
		{ mutingChannelsCache: emptyCache } as never,
		{ dimensions: 1 } as never,
		{ user, token: null },
	);
	const subscriber = new EventEmitter();
	const ws = Object.assign(new EventEmitter(), { send: vi.fn() });
	return { moduleRef, userProfileCache, roleService, connection, subscriber, ws };
}

function mockChannel(id: string, chName = 'userList') {
	return { id, chName, init: vi.fn(async () => true), dispose: vi.fn() };
}

describe('Connection', () => {
	test('disposal during fetch prevents cache writes and skips the fetch timer', async () => {
		const { connection, userProfileCache, roleService } = setupConnection();
		const fetch = Promise.withResolvers<{ mutedInstances: string[] }>();
		userProfileCache.fetch.mockReturnValueOnce(fetch.promise);
		const pending = connection.init();
		expect(userProfileCache.fetch).toHaveBeenCalledOnce();
		connection.dispose();
		fetch.resolve({ mutedInstances: ['host.example'] });
		await pending;
		await connection.fetch();
		expect(connection.userProfile).toBeNull();
		expect(userProfileCache.fetch).toHaveBeenCalledOnce();
		expect(roleService.isModerator).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	test('disposal during the moderator check skips the fetch timer', async () => {
		const { connection, roleService } = setupConnection();
		const started = Promise.withResolvers<void>();
		const check = Promise.withResolvers<boolean>();
		roleService.isModerator.mockImplementationOnce(() => {
			started.resolve();
			return check.promise;
		});
		const pending = connection.init();
		await started.promise;
		connection.dispose();
		check.resolve(true);
		await pending;
		expect(connection.isModerator).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('disposal clears a running fetch timer and removes the WebSocket message handler', async () => {
		const { connection, moduleRef, subscriber, ws } = setupConnection();
		const channel = mockChannel('list');
		moduleRef.create.mockResolvedValueOnce(channel);
		await connection.init();
		await connection.listen(subscriber, ws as never);
		await connection.connectChannel('list', {}, 'userList');
		expect(vi.getTimerCount()).toBe(1);
		expect(ws.listenerCount('message')).toBe(1);
		connection.dispose();
		connection.dispose();
		await connection.listen(subscriber, ws as never);
		await connection.connectChannel('late', {}, 'userList');
		expect(channel.dispose).toHaveBeenCalledOnce();
		expect(moduleRef.create).toHaveBeenCalledOnce();
		expect(ws.listenerCount('message')).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	test.each(['dispose', 'disconnectChannel'] as const)('%s cancels channel creation before init', async (cancel) => {
		const { connection, moduleRef } = setupConnection();
		const channel = mockChannel('list');
		const create = Promise.withResolvers<typeof channel>();
		moduleRef.create.mockReturnValueOnce(create.promise);
		const pending = connection.connectChannel('list', {}, 'userList');
		connection[cancel]('list');
		create.resolve(channel);
		await pending;
		expect(channel.init).not.toHaveBeenCalled();
	});

	test.each(['dispose', 'disconnectChannel'] as const)('%s cleans up a real user list channel after its init finishes', async (cancel) => {
		const { connection, moduleRef, subscriber, ws } = setupConnection();
		await connection.listen(subscriber, ws as never);
		const started = Promise.withResolvers<void>();
		const listExists = Promise.withResolvers<boolean>();
		const channel = new UserListChannel(
			{ exists: () => { started.resolve(); return listExists.promise; } } as never,
			{ find: vi.fn(async () => []) } as never,
			{ id: 'list', connection },
			{} as never,
			{} as never,
			{} as never,
		);
		const dispose = vi.spyOn(channel, 'dispose');
		moduleRef.create.mockResolvedValueOnce(channel);
		const pending = connection.connectChannel('list', { listId: 'list' }, 'userList', true);
		await started.promise;
		connection[cancel]('list');
		expect(dispose).toHaveBeenCalledOnce();
		listExists.resolve(true);
		await pending;
		expect(dispose).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
		expect(subscriber.listenerCount('userListStream:list')).toBe(0);
		expect(subscriber.listenerCount('notesStream')).toBe(0);
		expect(ws.send).not.toHaveBeenCalled();
	});

	test('replacing an ID during creation skips initialization of the stale channel', async () => {
		const { connection, moduleRef } = setupConnection();
		const first = mockChannel('list');
		const second = mockChannel('list');
		const create = Promise.withResolvers<typeof first>();
		moduleRef.create.mockReturnValueOnce(create.promise).mockResolvedValueOnce(second);

		const pending = connection.connectChannel('list', {}, 'userList');
		await connection.connectChannel('list', {}, 'userList');
		create.resolve(first);
		await pending;
		expect(first.init).not.toHaveBeenCalled();

		connection.disconnectChannel('list');
		expect(second.dispose).toHaveBeenCalledOnce();
	});

	test('replacing an ID disposes the first channel and preserves the replacement', async () => {
		const { connection, moduleRef, subscriber, ws } = setupConnection();
		await connection.listen(subscriber, ws as never);
		const first = mockChannel('list');
		const second = mockChannel('list');
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<boolean>();
		first.init.mockImplementationOnce(() => {
			started.resolve();
			return finish.promise;
		});
		moduleRef.create.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

		const pending = connection.connectChannel('list', {}, 'userList', true);
		await started.promise;
		await connection.connectChannel('list', {}, 'userList', true);
		expect(first.dispose).toHaveBeenCalledOnce();
		finish.resolve(false);
		await pending;

		expect(first.dispose).toHaveBeenCalledTimes(2);
		expect(second.dispose).not.toHaveBeenCalled();
		expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'connected', body: { id: 'list' } }));
		connection.disconnectChannel('list');
		expect(second.dispose).toHaveBeenCalledOnce();
	});

	test('concurrent creation counts toward the channel cap', async () => {
		const { connection, moduleRef } = setupConnection();
		const create = Promise.withResolvers<void>();
		moduleRef.create.mockImplementation(async (_constructor, contextId) => {
			await create.promise;
			const registration = moduleRef.registerRequestByContextId.mock.calls.find(([, id]) => id === contextId);
			ok(registration);
			return mockChannel(registration[0].id);
		});
		const pending = Array.from({ length: 33 }, (_, i) => connection.connectChannel(String(i), {}, 'userList'));
		expect(moduleRef.create).toHaveBeenCalledTimes(32);
		create.resolve();
		await Promise.all(pending);
		connection.disconnectChannel('0');
		await connection.connectChannel('32', {}, 'userList');
		expect(moduleRef.create).toHaveBeenCalledTimes(33);
		connection.dispose();
	});

	test('concurrent requests initialize only one shared channel', async () => {
		const { connection, moduleRef } = setupConnection();
		const first = mockChannel('first', 'main');
		const second = mockChannel('second', 'main');
		moduleRef.create.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
		await Promise.all([
			connection.connectChannel('first', {}, 'main'),
			connection.connectChannel('second', {}, 'main'),
		]);
		expect(moduleRef.create).toHaveBeenCalledTimes(2);
		expect(first.init).toHaveBeenCalledOnce();
		expect(second.init).not.toHaveBeenCalled();
		connection.dispose();
		expect(first.dispose).toHaveBeenCalledOnce();
	});

	test('initialization errors dispose the channel and reach direct callers', async () => {
		const { connection, moduleRef } = setupConnection();
		const channel = mockChannel('main', 'main');
		const replacement = mockChannel('replacement', 'main');
		const error = new Error('init failed');
		channel.init.mockRejectedValueOnce(error);
		channel.dispose.mockImplementationOnce(() => { throw new Error('dispose failed'); });
		moduleRef.create.mockResolvedValueOnce(channel).mockResolvedValueOnce(replacement);
		await expect(connection.connectChannel('main', {}, 'main')).rejects.toBe(error);
		expect(channel.dispose).toHaveBeenCalledOnce();

		await connection.connectChannel('replacement', {}, 'main');
		expect(replacement.init).toHaveBeenCalledOnce();
		connection.dispose();
	});

	test('an unknown channel rejects direct calls and is ignored on the WebSocket', async () => {
		const { connection, moduleRef, subscriber, ws } = setupConnection();
		await connection.listen(subscriber, ws as never);
		await expect(connection.connectChannel('unknown', {}, 'unknown')).rejects.toThrow('no such channel: unknown');
		ws.emit('message', Buffer.from(JSON.stringify({ type: 'connect', body: { id: 'unknown', channel: 'unknown' } })));
		expect(moduleRef.create).not.toHaveBeenCalled();
		expect(ws.send).not.toHaveBeenCalled();
	});

	test.each([
		['main', (connection: Connection) => new MainChannel({ id: 'channel', connection }, {} as never)],
		['drive', (connection: Connection) => new DriveChannel({ id: 'channel', connection })],
		['admin', (connection: Connection) => new AdminChannel({ id: 'channel', connection })],
	] as const)('disconnecting %s removes its subscriber callback', async (name, makeChannel) => {
		const { connection, moduleRef, subscriber, ws } = setupConnection();
		await connection.listen(subscriber, ws as never);
		moduleRef.create.mockResolvedValueOnce(makeChannel(connection));
		await connection.connectChannel('channel', {}, name);
		const eventName = name + 'Stream:' + user.id;
		const payload = { type: 'test', body: {} };

		expect(subscriber.listenerCount(eventName)).toBe(1);
		subscriber.emit(eventName, payload);
		expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'channel', body: { id: 'channel', ...payload } }));

		connection.disconnectChannel('channel');
		expect(subscriber.listenerCount(eventName)).toBe(0);
		subscriber.emit(eventName, payload);
		expect(ws.send).toHaveBeenCalledOnce();
	});

	test('dispose isolates throwing channels so remaining channels are still disposed', async () => {
		const { connection, moduleRef } = setupConnection();
		const failing = mockChannel('first', 'homeTimeline');
		const healthy = mockChannel('second', 'localTimeline');
		failing.dispose.mockImplementationOnce(() => { throw new Error('channel dispose failed'); });
		moduleRef.create.mockResolvedValueOnce(failing).mockResolvedValueOnce(healthy);

		await connection.connectChannel('first', {}, 'homeTimeline');
		await connection.connectChannel('second', {}, 'localTimeline');

		expect(() => connection.dispose()).not.toThrow();
		expect(failing.dispose).toHaveBeenCalledOnce();
		expect(healthy.dispose).toHaveBeenCalledOnce();
	});

	test('replacing an existing channel ID succeeds even at the 32-channel limit', async () => {
		const { connection, moduleRef } = setupConnection();
		moduleRef.create.mockImplementation(async (_constructor, contextId) => {
			const registration = moduleRef.registerRequestByContextId.mock.calls.findLast(([, id]) => id === contextId);
			ok(registration);
			return mockChannel(registration[0].id);
		});
		for (let i = 0; i < 32; i++) {
			await connection.connectChannel(String(i), {}, 'userList');
		}
		expect(moduleRef.create).toHaveBeenCalledTimes(32);

		await connection.connectChannel('0', {}, 'userList');
		expect(moduleRef.create).toHaveBeenCalledTimes(33);
		connection.dispose();
	});

	test('QueueStatsChannel returns empty history immediately and unsubscribes on disconnect', async () => {
		const { connection, moduleRef, subscriber, ws } = setupConnection();
		await connection.listen(subscriber, ws as never);
		const stats = { subscribe: vi.fn(), unsubscribe: vi.fn() };
		const channel = new QueueStatsChannel({ id: 'q1', connection }, stats as unknown as QueueStatsService);
		moduleRef.create.mockResolvedValueOnce(channel);
		await connection.connectChannel('q1', {}, 'queueStats');

		channel.onMessage('requestLog', { id: 'req-1', length: 10 });
		expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
			type: 'channel',
			body: { id: 'q1', type: 'statsLog', body: [] },
		}));

		connection.disconnectChannel('q1');
		expect(stats.subscribe).toHaveBeenCalledOnce();
		expect(stats.unsubscribe).toHaveBeenCalledExactlyOnceWith(stats.subscribe.mock.calls[0][0]);
	});

	test('upgrade still destroys socket and disposes stream when error write throws', async () => {
		const server = createServer();
		const redis = new EventEmitter();
		const stream = {
			init: vi.fn(async () => { throw new Error('init boom'); }),
			listen: vi.fn(async () => {}),
			dispose: vi.fn(),
		};
		const svc = new StreamingApiServerService(
			redis as never,
			{ create: vi.fn(async () => stream), registerRequestByContextId: vi.fn() } as never,
			{ authenticate: vi.fn(async () => [user, null]) } as never,
			{ updateLastActiveDate: vi.fn() } as never,
		);
		svc.attach(server);
		const badSocket = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
		vi.spyOn(badSocket, 'write').mockImplementation(() => { throw new Error('write failed'); });
		const destroySpy = vi.spyOn(badSocket, 'destroy');
		const handler = server.listeners('upgrade')[0] as (req: IncomingMessage, sock: Duplex, head: Buffer) => Promise<void>;
		await expect(handler({ url: '/streaming', method: 'GET', headers: { host: 'localhost' } } as IncomingMessage, badSocket, Buffer.alloc(0))).resolves.toBeUndefined();
		expect(destroySpy).toHaveBeenCalled();
		expect(stream.dispose).toHaveBeenCalledOnce();
		await svc.detach();
	});

	test('WebSocket error event triggers cleanup and termination even if stream.dispose throws', async () => {
		const server = createServer();
		const redis = new EventEmitter();
		let capturedWs: WebSocket | undefined;
		const stream = {
			init: vi.fn(async () => {}),
			listen: vi.fn(async (_ev: EventEmitter, ws: WebSocket) => { capturedWs = ws; }),
			dispose: vi.fn(() => { throw new Error('dispose boom'); }),
		};
		const svc = new StreamingApiServerService(
			redis as never,
			{ create: vi.fn(async () => stream), registerRequestByContextId: vi.fn() } as never,
			{ authenticate: vi.fn(async () => [user, null]) } as never,
			{ updateLastActiveDate: vi.fn() } as never,
		);
		svc.attach(server);
		const sock = new Duplex({ read() {}, write(_c, _e, cb) { cb(); } });
		const handler = server.listeners('upgrade')[0] as (req: IncomingMessage, s: Duplex, head: Buffer) => Promise<void>;
		await handler({
			url: '/streaming',
			method: 'GET',
			headers: {
				host: 'localhost',
				upgrade: 'websocket',
				'sec-websocket-version': '13',
				'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
			},
		} as IncomingMessage, sock, Buffer.alloc(0));
		const ws = capturedWs;
		ok(ws);
		const termSpy = vi.spyOn(ws, 'terminate');
		expect(() => ws.emit('error', new Error('ws err'))).not.toThrow();
		expect(stream.dispose).toHaveBeenCalledOnce();
		expect(termSpy).toHaveBeenCalledOnce();
		sock.destroy();
		await svc.detach();
	});
});
