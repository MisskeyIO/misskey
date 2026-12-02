/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { createConnection } from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { HealthServer } from '@/boot/health-server.js';
import { QueueProcessorService } from '@/queue/QueueProcessorService.js';

function mockQueueProcessor(ready: Promise<void>, running: Promise<void>) {
	const worker = { run: () => running, waitUntilReady: () => ready };
	const logError = vi.fn();
	const processor = Object.create(QueueProcessorService.prototype) as QueueProcessorService;
	Object.assign(processor, {
		checkMissingScheduledNoteProcessorService: { process: async () => {} },
		logger: { error: logError },
		systemQueueWorker: worker,
		dbQueueWorker: worker,
		deliverQueueWorkers: [],
		inboxQueueWorkers: [],
		userWebhookDeliverQueueWorker: worker,
		systemWebhookDeliverQueueWorker: worker,
		relationshipQueueWorkers: [],
		objectStorageQueueWorker: worker,
		endedPollNotificationQueueWorker: worker,
		postScheduledNoteQueueWorker: worker,
	});
	return { processor, logError };
}

describe('queue health probe', () => {
	let server: HealthServer;
	let port: number;
	const url = (path: string) => `http://127.0.0.1:${port}${path}`;

	beforeEach(async () => {
		server = new HealthServer();
		port = await server.start(0, '127.0.0.1');
	});

	afterEach(async () => await server.close());

	test.each(['/', '/healthz', '/api/meta?probe=1'])('serves GET and HEAD on %s until marked unready', async path => {
		const get = await fetch(url(path));
		expect(get.status).toBe(200);
		expect(get.headers.get('content-type')).toBe('application/json');
		expect(await get.json()).toEqual({ ok: true });

		const head = await fetch(url(path), { method: 'HEAD' });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe('');

		server.markNotReady();
		const stopping = await fetch(url(path));
		expect(stopping.status).toBe(503);
		expect(await stopping.json()).toEqual({ ok: false });
		expect((await fetch(url(path), { method: 'HEAD' })).status).toBe(503);
	});

	test('flips all probes to 503 when a ready worker loop fails', async () => {
		const running = Promise.withResolvers<void>();
		const { processor, logError } = mockQueueProcessor(Promise.resolve(), running.promise);
		const failed = Promise.withResolvers<void>();
		await processor.start(true, () => {
			server.markNotReady();
			failed.resolve();
		});
		expect((await fetch(url('/healthz'))).status).toBe(200);

		const error = new Error('worker loop failed');
		running.reject(error);
		await failed.promise;
		expect(logError).toHaveBeenCalledExactlyOnceWith(error);
		for (const path of ['/', '/healthz', '/api/meta']) {
			expect((await fetch(url(path))).status).toBe(503);
		}
	});

	test('handles a late readiness rejection after the worker loop fails during startup', async () => {
		const ready = Promise.withResolvers<void>();
		const running = Promise.withResolvers<void>();
		const { processor } = mockQueueProcessor(ready.promise, running.promise);
		const failed = vi.fn();
		const startup = processor.start(true, failed);
		const error = new Error('worker failed during startup');
		running.reject(error);

		await expect(startup).rejects.toBe(error);
		ready.reject(new Error('Redis connection closed'));
		expect(failed).toHaveBeenCalledOnce();
	});

	test('rejects unrelated paths and methods', async () => {
		expect((await fetch(url('/other'))).status).toBe(404);
		expect((await fetch(url('/api/meta'), { method: 'POST' })).status).toBe(404);
	});

	test('closes within the deadline when a probe leaves its request body incomplete', async () => {
		const socket = createConnection({ host: '127.0.0.1', port });
		try {
			await once(socket, 'connect');
			const response = once(socket, 'data');
			socket.write('GET /healthz HTTP/1.1\r\nHost: localhost\r\nContent-Length: 20\r\nConnection: keep-alive\r\n\r\npartial');
			const [data] = await response;
			expect(String(data)).toContain('200 OK');

			const started = performance.now();
			const disconnected = once(socket, 'close');
			await server.close();
			await disconnected;
			expect(performance.now() - started).toBeLessThan(2000);
		} finally {
			socket.destroy();
		}
	}, 2500);

	test('reports bind failures and releases the port on close', async () => {
		const other = new HealthServer();
		await expect(other.start(port, '127.0.0.1')).rejects.toMatchObject({ code: 'EADDRINUSE' });
		await server.close();
		try {
			expect(await other.start(port, '127.0.0.1')).toBe(port);
		} finally {
			await other.close();
		}
	});
});
