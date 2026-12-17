/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const healthProbePaths = ['/', '/healthz', '/api/meta'] as const;

export class HealthServer {
	private ready = true;
	private readonly server = createServer((request, response) => {
		const path = request.url?.split('?', 1)[0];
		if ((request.method !== 'GET' && request.method !== 'HEAD') || !healthProbePaths.some(probe => probe === path)) {
			response.writeHead(404).end();
			return;
		}

		const body = this.ready ? '{"ok":true}' : '{"ok":false}';
		response.writeHead(this.ready ? 200 : 503, {
			'Content-Type': 'application/json',
			'Content-Length': body.length,
			'Cache-Control': 'no-store',
		});
		response.end(request.method === 'HEAD' ? undefined : body);
	});

	public async start(port: number, host = '0.0.0.0'): Promise<number> {
		const listening = once(this.server, 'listening');
		this.server.listen(port, host);
		await listening;
		return (this.server.address() as AddressInfo).port;
	}

	public markNotReady(): void {
		this.ready = false;
	}

	public async close(): Promise<void> {
		this.markNotReady();
		if (!this.server.listening) return;
		await new Promise<void>((resolve, reject) => {
			const deadline = setTimeout(() => this.server.closeAllConnections(), 1000);
			deadline.unref();
			this.server.close(error => {
				clearTimeout(deadline);
				if (error) reject(error);
				else resolve();
			});
			this.server.closeIdleConnections();
		});
	}
}
