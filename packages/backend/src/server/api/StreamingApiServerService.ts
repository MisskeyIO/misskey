/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { EventEmitter } from 'events';
import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import * as WebSocket from 'ws';
import { DI } from '@/di-symbols.js';
import type { MiAccessToken } from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import { MiLocalUser } from '@/models/User.js';
import { UserService } from '@/core/UserService.js';
import { runWithoutActiveSpan } from '@/core/telemetry/telemetry-registry.js';
import { AuthenticateService, AuthenticationError } from './AuthenticateService.js';
import MainStreamConnection, { ConnectionRequest } from './stream/Connection.js';
import type * as http from 'node:http';
import { ContextIdFactory, ModuleRef } from '@nestjs/core';

@Injectable()
export class StreamingApiServerService {
	#wss: WebSocket.WebSocketServer;
	#connections = new Map<WebSocket.WebSocket, number>();
	#cleanConnectionsIntervalId: NodeJS.Timeout | null = null;

	constructor(
		@Inject(DI.redisForSub)
		private redisForSub: Redis.Redis,

		private moduleRef: ModuleRef,
		private authenticateService: AuthenticateService,
		private usersService: UserService,
	) {
	}

	@bindThis
	public attach(server: http.Server): void {
		this.#wss = new WebSocket.WebSocketServer({
			noServer: true,
		});

		server.on('upgrade', async (request, socket, head) => {
			let socketClosed = false;
			const onSocketClose = () => { socketClosed = true; };
			const isSocketClosed = () => socketClosed || socket.destroyed || !socket.writable;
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
			socket.once('end', onSocketClose);
			socket.on('error', onSocketError);

			let stream: MainStreamConnection | undefined;
			let upgraded = false;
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

				const initializedStream = stream;
				this.#wss.handleUpgrade(request, socket, head, (ws) => {
					upgraded = true;
					this.#wss.emit('connection', ws, request, {
						stream: initializedStream, user, app,
					});
				});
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
				socket.off('close', onSocketClose);
				socket.off('end', onSocketClose);
				socket.off('error', onSocketError);
				if (!upgraded) {
					try {
						stream?.dispose();
					} catch {
						// Ensure aborted upgrade cleanup never leaks an unhandled rejection.
					}
				}
			}
		});

		const globalEv = new EventEmitter();

		this.redisForSub.on('message', (_: string, data: string) => {
			runWithoutActiveSpan(() => {
				const parsed = JSON.parse(data);
				globalEv.emit('message', parsed);
			});
		});

		this.#wss.on('connection', async (connection: WebSocket.WebSocket, request: http.IncomingMessage, ctx: {
			stream: MainStreamConnection,
			user: MiLocalUser | null;
			app: MiAccessToken | null
		}) => {
			const { stream, user } = ctx;

			const ev = new EventEmitter();

			function onRedisMessage(data: any): void {
				ev.emit(data.channel, data.message);
			}

			let closed = false;
			let userUpdateIntervalId: NodeJS.Timeout | null = null;
			const isClosed = () => closed || connection.readyState === WebSocket.WebSocket.CLOSING || connection.readyState === WebSocket.WebSocket.CLOSED;
			const onPong = () => { this.#connections.set(connection, Date.now()); };
			const cleanup = () => {
				if (closed) return;
				closed = true;
				connection.off('close', cleanup);
				connection.off('error', onError);
				connection.off('pong', onPong);
				globalEv.off('message', onRedisMessage);
				this.#connections.delete(connection);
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
			if (isClosed()) {
				cleanup();
				return;
			}

			globalEv.on('message', onRedisMessage);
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

			this.#connections.set(connection, Date.now());
			connection.on('pong', onPong);

			if (user) {
				userUpdateIntervalId = setInterval(() => {
					void Promise.resolve(this.usersService.updateLastActiveDate(user)).catch(() => {});
				}, 1000 * 60 * 5);
				void Promise.resolve(this.usersService.updateLastActiveDate(user)).catch(() => {});
			}
		});

		// 一定期間通信が無いコネクションは実際には切断されている可能性があるため定期的にterminateする
		this.#cleanConnectionsIntervalId = setInterval(() => {
			const now = Date.now();
			for (const [connection, lastActive] of this.#connections.entries()) {
				if (now - lastActive > 1000 * 60 * 2) {
					connection.terminate();
					this.#connections.delete(connection);
				} else {
					connection.ping();
				}
			}
		}, 1000 * 60);
	}

	@bindThis
	public detach(): Promise<void> {
		if (this.#cleanConnectionsIntervalId) {
			clearInterval(this.#cleanConnectionsIntervalId);
			this.#cleanConnectionsIntervalId = null;
		}
		return new Promise((resolve) => {
			this.#wss.close(() => resolve());
		});
	}
}
