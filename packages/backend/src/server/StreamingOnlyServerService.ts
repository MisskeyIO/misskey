/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import cluster from 'node:cluster';
import { chmodSync, rmSync } from 'node:fs';
import { Inject, Injectable } from '@nestjs/common';
import Fastify, { type FastifyInstance } from 'fastify';
import { healthProbePaths } from '@/boot/health-server.js';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { StreamingApiServerService } from './api/StreamingApiServerService.js';
import { registerHttpAccessLog } from './http-access-log.js';
import type { Duplex } from 'node:stream';
import type { BeforeApplicationShutdown } from '@nestjs/common';

@Injectable()
export class StreamingOnlyServerService implements BeforeApplicationShutdown {
	private fastify?: FastifyInstance;
	private readonly upgradeSockets = new Set<Duplex>();
	private shuttingDown = false;

	constructor(
		@Inject(DI.config)
		private readonly config: Config,
		private readonly streamingApiServerService: StreamingApiServerService,
	) {
	}

	public async launch(): Promise<string> {
		const fastify = Fastify({
			trustProxy: this.config.trustProxy,
			logger: false,
		});
		this.fastify = fastify;
		registerHttpAccessLog(fastify);

		for (const path of healthProbePaths) {
			fastify.get(path, async (_request, reply) => {
				reply.header('Cache-Control', 'no-store');
				reply.code(this.shuttingDown ? 503 : 200);
				return { ok: !this.shuttingDown };
			});
		}

		// Keep the original upgrade request, including its URL, headers and socket.
		// Only the streaming route is exposed in this mode.
		this.streamingApiServerService.attach(fastify.server);
		const [upgrade] = fastify.server.listeners('upgrade');
		fastify.server.off('upgrade', upgrade);
		fastify.server.on('upgrade', (request, socket, head) => {
			if (this.shuttingDown || request.url?.split('?', 1)[0] !== '/streaming') {
				const status = this.shuttingDown ? '503 Service Unavailable' : '404 Not Found';
				socket.once('error', () => socket.destroy());
				socket.once('finish', () => socket.destroy());
				socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
				return;
			}

			this.upgradeSockets.add(socket);
			socket.once('close', () => this.upgradeSockets.delete(socket));
			upgrade.call(fastify.server, request, socket, head);
		});

		if (this.config.socket) {
			// In cluster mode the primary clears the socket before forking.
			if (!cluster.isWorker) rmSync(this.config.socket, { force: true });
			const address = await fastify.listen({ path: this.config.socket });
			if (this.config.chmodSocket) chmodSync(this.config.socket, this.config.chmodSocket);
			return address;
		}

		return await fastify.listen({ port: this.config.port, host: this.config.bind ?? '::' });
	}

	public async beforeApplicationShutdown(): Promise<void> {
		if (!this.fastify || this.shuttingDown) return;
		this.shuttingDown = true;

		// Raw upgraded sockets are outside Fastify's connection tracking.
		// Allow them to drain, then close any remaining sockets before tearing down DI.
		const deadline = setTimeout(() => {
			for (const socket of this.upgradeSockets) socket.destroy();
			this.fastify?.server.closeAllConnections();
		}, 5_000);
		try {
			await Promise.all([this.fastify.close(), this.streamingApiServerService.detach()]);
		} finally {
			clearTimeout(deadline);
		}
	}
}
