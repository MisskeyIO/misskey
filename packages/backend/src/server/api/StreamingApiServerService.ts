/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'events';
import process from 'node:process';
import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import * as WebSocket from 'ws';
import { ContextIdFactory, ModuleRef } from '@nestjs/core';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { MiAccessToken } from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import { MiLocalUser } from '@/models/User.js';
import { UserService } from '@/core/UserService.js';
import { ensureStreamingPubSubSubscribed, getRedisPubSubMessages, registerStreamingPubSubInterest, type RedisPubSubMessage } from '@/misc/redis-pubsub.js';
import { AuthenticateService, AuthenticationError } from './AuthenticateService.js';
import MainStreamConnection, { ConnectionRequest, MAX_SEND_BUFFER_BYTES } from './stream/Connection.js';
import type * as http from 'node:http';
import type { Duplex } from 'node:stream';

@Injectable()
export class StreamingApiServerService {
	#detach?: (graceMs: number) => Promise<void>;

	constructor(
		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		private moduleRef: ModuleRef,
		private authenticateService: AuthenticateService,
		private usersService: UserService,

		@Inject(DI.config)
		private config?: Config,
	) {
	}

	@bindThis
	public attach(server: http.Server): void {
		if (this.#detach) return;

		const wss = new WebSocket.WebSocketServer({
			noServer: true,
			autoPong: false,
			// Clients send JSON commands and IDs. File uploads use HTTP.
			maxPayload: 1024 * 1024,
		});
		const connections = new Map<WebSocket.WebSocket, number>();
		const pendingSockets = new Set<Duplex>();

		const onUpgrade = async (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
			pendingSockets.add(socket);
			let socketClosed = false;
			const onSocketClose = () => {
				socketClosed = true;
				pendingSockets.delete(socket);
			};
			const onSocketEnd = () => {
				socketClosed = true;
				socket.destroy();
			};
			const isSocketClosed = () => socketClosed || socket.destroyed || socket.readableEnded || !socket.writable;
			// HTTP has already detached its error handler from the upgrade socket.
			const onSocketError = () => {
				socketClosed = true;
				try {
					socket.destroy();
				} catch {
					// Ignore socket destruction errors during aborted upgrades.
				}
			};
			const writeAndDestroySocket = (payload?: string) => {
				if (payload != null && !isSocketClosed()) {
					try {
						socket.write(payload);
					} catch {
						// Socket may close synchronously while writing the error response.
					}
				}
				try {
					socket.destroy();
				} catch {
					// Ignore socket destruction errors.
				}
			};
			socket.once('close', onSocketClose);
			socket.once('end', onSocketEnd);
			socket.on('error', onSocketError);

			let stream: MainStreamConnection | undefined;
			const upgrade = { completed: false };
			let handledHandshake = false;
			let authenticated = false;
			try {
				if (request.url == null) {
					writeAndDestroySocket('HTTP/1.1 400 Bad Request\r\n\r\n');
					return;
				}

				const q = new URL(request.url, `http://${request.headers.host}`).searchParams;

				let user: MiLocalUser | null = null;
				let app: MiAccessToken | null = null;

				// https://datatracker.ietf.org/doc/html/rfc6750.html#section-2.1
				// Note that the standard WHATWG WebSocket API does not support setting any headers,
				// but non-browser apps may still be able to set it.
				const token = request.headers.authorization?.startsWith('Bearer ')
					? request.headers.authorization.slice(7)
					: q.get('i');

				[user, app] = await this.authenticateService.authenticate(token);
				if (isSocketClosed()) return;

				if (app !== null && !app.permission.some(p => p === 'read:account')) {
					throw new AuthenticationError('Your app does not have necessary permissions to use websocket API.');
				}

				authenticated = true;
				if (user?.isSuspended) {
					writeAndDestroySocket('HTTP/1.1 403 Forbidden\r\n\r\n');
					return;
				}

				const contextId = ContextIdFactory.create();
				this.moduleRef.registerRequestByContextId<ConnectionRequest>({
					user,
					token: app,
				}, contextId);
				stream = await this.moduleRef.create(MainStreamConnection, contextId);
				if (isSocketClosed()) return;

				await stream.init();
				if (isSocketClosed()) return;

				if (this.config && process.env.MK_ONLY_SERVER === 'true') {
					await ensureStreamingPubSubSubscribed(this.redisForSub, this.config.host);
					if (isSocketClosed()) return;
				}

				const initializedStream = stream;
				wss.handleUpgrade(request, socket, head, (ws) => {
					upgrade.completed = true;
					wss.emit('connection', ws, request, {
						stream: initializedStream, user, app,
					});
				});
				handledHandshake = true;
			} catch (e) {
				if (!authenticated && e instanceof AuthenticationError) {
					writeAndDestroySocket([
						'HTTP/1.1 401 Unauthorized',
						'WWW-Authenticate: Bearer realm="Misskey", error="invalid_token", error_description="Failed to authenticate"',
					].join('\r\n') + '\r\n\r\n');
				} else {
					writeAndDestroySocket('HTTP/1.1 500 Internal Server Error\r\n\r\n');
				}
			} finally {
				pendingSockets.delete(socket);
				socket.off('close', onSocketClose);
				socket.off('end', onSocketEnd);
				socket.off('error', onSocketError);
				if (!upgrade.completed) {
					// ws ends rejected handshakes itself so the response can drain.
					if (!socket.destroyed && !(handledHandshake && socket.writableEnded)) writeAndDestroySocket();
					try {
						stream?.dispose();
					} catch {
						// Ensure aborted upgrade cleanup never leaks an unhandled rejection.
					}
				}
			}
		};
		server.on('upgrade', onUpgrade);

		// Track each connection once per channel, even when several of its handlers share it.
		const subscribersByChannel = new Map<string, Set<EventEmitter>>();
		const messages = getRedisPubSubMessages(this.redisForSub);
		const onMessage = ({ channel, message }: RedisPubSubMessage) => {
			const subscribers = subscribersByChannel.get(channel);
			if (!subscribers) return;
			// Emitting can synchronously change subscriptions through the listener hooks below.
			const snapshot = [...subscribers];
			for (const subscriber of snapshot) subscriber.emit(channel, message);
		};
		const unregisterInterest = this.config && registerStreamingPubSubInterest(this.redisForSub, this.config.host, channel => subscribersByChannel.has(channel));
		messages.on('message', onMessage);

		wss.on('connection', async (connection: WebSocket.WebSocket, _request: http.IncomingMessage, ctx: {
			stream: MainStreamConnection,
			user: MiLocalUser | null;
			app: MiAccessToken | null
		}) => {
			const { stream, user } = ctx;

			const ev = new EventEmitter();

			ev.on('newListener', channel => {
				if (typeof channel !== 'string' || channel === 'newListener' || channel === 'removeListener') return;
				let subscribers = subscribersByChannel.get(channel);
				if (!subscribers) {
					subscribers = new Set();
					subscribersByChannel.set(channel, subscribers);
				}
				subscribers.add(ev);
			});
			ev.on('removeListener', channel => {
				if (typeof channel !== 'string' || ev.listenerCount(channel) > 0) return;
				const subscribers = subscribersByChannel.get(channel);
				if (subscribers?.delete(ev) && subscribers.size === 0) subscribersByChannel.delete(channel);
			});

			let closed = false;
			let userUpdateIntervalId: NodeJS.Timeout | null = null;
			const isClosed = () => closed || connection.readyState === WebSocket.WebSocket.CLOSING || connection.readyState === WebSocket.WebSocket.CLOSED;
			const onPong = () => { connections.set(connection, Date.now()); };
			let pendingPongs = 0;
			const onPongSent = () => { pendingPongs--; };
			const onPing = (data: Buffer) => {
				if (connection.readyState !== WebSocket.WebSocket.OPEN) return;
				// Match ws's default pending-pong limit while checking the byte budget before writing.
				if (pendingPongs >= 60 || connection.bufferedAmount + data.byteLength + 2 > MAX_SEND_BUFFER_BYTES) {
					connection.terminate();
					return;
				}
				pendingPongs++;
				connection.pong(data, false, onPongSent);
			};
			const cleanup = () => {
				if (closed) return;
				closed = true;
				connection.off('close', cleanup);
				connection.off('error', onError);
				connection.off('pong', onPong);
				connection.off('ping', onPing);
				connections.delete(connection);
				if (userUpdateIntervalId) {
					clearInterval(userUpdateIntervalId);
					userUpdateIntervalId = null;
				}
				ev.removeAllListeners();
				try {
					stream.dispose();
				} catch {
					// Keep connection teardown resilient even if a channel dispose fails.
				}
			};
			const onError = () => {
				cleanup();
				try {
					connection.terminate();
				} catch {
					// Ignore termination errors on broken sockets.
				}
			};

			connection.once('close', cleanup);
			connection.on('error', onError);
			connection.on('ping', onPing);
			if (isClosed()) {
				cleanup();
				return;
			}

			try {
				await stream.listen(ev, connection);
			} catch {
				cleanup();
				try {
					connection.terminate();
				} catch {
					// Ignore termination errors during failed setup.
				}
				return;
			}
			if (isClosed()) {
				cleanup();
				return;
			}

			connections.set(connection, Date.now());
			connection.on('pong', onPong);

			if (user) {
				userUpdateIntervalId = setInterval(() => {
					void Promise.resolve(this.usersService.updateLastActiveDate(user)).catch(() => {});
				}, 1000 * 60 * 5);
				void Promise.resolve(this.usersService.updateLastActiveDate(user)).catch(() => {});
			}
		});

		// 一定期間通信が無いコネクションは実際には切断されている可能性があるため定期的にterminateする
		const cleanConnectionsIntervalId = setInterval(() => {
			const now = Date.now();
			for (const [connection, lastActive] of connections.entries()) {
				if (now - lastActive > 1000 * 60 * 2 || connection.bufferedAmount + 2 > MAX_SEND_BUFFER_BYTES) {
					connection.terminate();
					connections.delete(connection);
				} else {
					connection.ping();
				}
			}
		}, 1000 * 60);

		let detached: Promise<void> | undefined;
		this.#detach = (graceMs) => detached ??= new Promise<void>(resolve => {
			clearInterval(cleanConnectionsIntervalId);
			server.off('upgrade', onUpgrade);
			messages.off('message', onMessage);
			unregisterInterest?.();
			for (const socket of pendingSockets) socket.destroy();
			pendingSockets.clear();
			const shutdownTimer = setTimeout(() => {
				for (const client of wss.clients) client.terminate();
			}, graceMs).unref();
			wss.close(() => {
				clearTimeout(shutdownTimer);
				resolve();
			});
			for (const client of wss.clients) {
				if (client.readyState === WebSocket.WebSocket.OPEN) client.close(1001, 'Server shutting down');
			}
		});
	}

	@bindThis
	public async detach(graceMs = 1000): Promise<void> {
		const detach = this.#detach;
		await detach?.(graceMs);
		if (this.#detach === detach) this.#detach = undefined;
	}
}
