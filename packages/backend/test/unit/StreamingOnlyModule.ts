/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { createConnection } from 'node:net';
import { ContextIdFactory, ModuleRef, ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { loadConfig } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { QueueStatsService } from '@/daemons/QueueStatsService.js';
import { StreamingOnlyModule } from '@/StreamingOnlyModule.js';
import { StreamingOnlyServerService } from '@/server/StreamingOnlyServerService.js';
import { AuthenticateService } from '@/server/api/AuthenticateService.js';
import MainStreamConnection from '@/server/api/stream/Connection.js';
import type { Type } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';

describe('streaming-only role', () => {
	let app: TestingModule;
	let closeApp: (() => Promise<void>) | undefined;
	let address: string;

	beforeAll(async () => {
		const config = { ...loadConfig(), port: 0, bind: '127.0.0.1', socket: undefined };
		app = await Test.createTestingModule({ imports: [StreamingOnlyModule] })
			.overrideProvider(DI.config).useValue(config)
			.compile();
		closeApp = () => app.close();
		await app.init();
		address = await app.get(StreamingOnlyServerService).launch();
	});

	afterAll(async () => await closeApp?.());

	test('resolves every streaming provider and excludes HTTP subsystems', async () => {
		const modules = [...app.get(ModulesContainer).values()];
		const streamingModule = modules.find(module => module.metatype === StreamingOnlyModule);
		if (!streamingModule) throw new Error('StreamingOnlyModule is missing');
		const moduleRef = app.select(StreamingOnlyModule).get(ModuleRef, { strict: true });
		const connectionContext = ContextIdFactory.create();
		moduleRef.registerRequestByContextId({ user: null, token: null }, connectionContext);
		const connection = await moduleRef.create(MainStreamConnection, connectionContext);

		for (const [token, provider] of streamingModule.providers) {
			if (typeof token !== 'function') continue;
			if (provider.isDependencyTreeStatic() && !provider.isTransient) {
				expect(moduleRef.get(token, { strict: true })).toBeInstanceOf(token);
			} else {
				const channelContext = ContextIdFactory.create();
				moduleRef.registerRequestByContextId({ id: 'test', connection }, channelContext);
				const context = token === MainStreamConnection ? connectionContext : channelContext;
				expect(await moduleRef.create(token as Type<unknown>, context)).toBeInstanceOf(token);
			}
		}

		expect(modules.map(module => module.metatype.name)).not.toContain('EndpointsModule');
		const tokens = modules.flatMap(module => [...module.providers.keys()]);
		expect(tokens.some(token => typeof token === 'string' && token.startsWith('ep:'))).toBe(false);
		expect(moduleRef.get(QueueStatsService, { strict: true })).toBeInstanceOf(QueueStatsService);
	});

	test.each(['/', '/healthz', '/api/meta'])('serves GET and HEAD probes on %s', async path => {
		const get = await fetch(address + path);
		expect(get.status).toBe(200);
		expect(await get.json()).toEqual({ ok: true });
		const head = await fetch(address + path, { method: 'HEAD' });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe('');
	});

	test('dispatches a real upgrade and preserves query and Bearer auth handling', async () => {
		const authenticate = vi.spyOn(app.get(AuthenticateService), 'authenticate').mockResolvedValue([null, null]);
		const streamUrl = address.replace('http:', 'ws:') + '/streaming?i=query%2Btoken';
		for (const headers of [{}, { Authorization: 'Bearer header-token', Origin: 'https://example.com', 'X-Forwarded-For': '192.0.2.1' }]) {
			const socket = new WebSocket(streamUrl, { headers });
			try {
				await once(socket, 'open');
			} finally {
				const closed = once(socket, 'close');
				socket.close();
				await closed;
			}
		}
		expect(authenticate.mock.calls).toEqual([['query+token'], ['header-token']]);
	});

	test('rejects other HTTP and upgrade routes', async () => {
		expect((await fetch(address + '/api/notes')).status).toBe(404);
		const socket = new WebSocket(address.replace('http:', 'ws:') + '/other');
		await expect(once(socket, 'open')).rejects.toThrow('Unexpected server response: 404');
	});

	test('closes a rejected upgrade after flushing the response while the client stays half-open', async () => {
		const { hostname, port, host } = new URL(address);
		const socket = createConnection({ host: hostname, port: Number(port), allowHalfOpen: true });
		let response = '';
		socket.setEncoding('utf8');
		socket.on('data', chunk => { response += chunk; });
		let shutdown: Promise<void> | undefined;
		try {
			const ended = once(socket, 'end', { signal: AbortSignal.timeout(2_000) });
			socket.write(`GET /other HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
			await ended;
			expect(response).toBe('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');

			let stopped = false;
			closeApp = undefined;
			shutdown = app.close().then(() => { stopped = true; });
			await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 2_000 });
			expect(socket.writableEnded).toBe(false);
		} finally {
			socket.destroy();
			await shutdown;
		}
	});
});
