/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { Response } from 'node-fetch';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FetchInstanceMetadataService } from '@/core/FetchInstanceMetadataService.js';
import { discardResponseBody, HttpRequestService } from '@/core/HttpRequestService.js';
import { StatusError } from '@/misc/status-error.js';
import { DeliverProcessorService } from '@/queue/processors/DeliverProcessorService.js';
import type { AddressInfo } from 'node:net';
import type { Server, ServerResponse } from 'node:http';
import type { Config } from '@/config.js';
import type { MiInstance } from '@/models/Instance.js';

describe('discardResponseBody', () => {
	afterEach(() => vi.useRealTimers());

	test('drains exactly 4 KiB and removes its listeners and timer', async () => {
		vi.useFakeTimers();
		const body = new PassThrough({ autoDestroy: false });
		const response = new Response(body);
		const ended = once(body, 'end');
		discardResponseBody(response);
		body.write(Buffer.alloc(2048));
		body.end(Buffer.alloc(2048));
		await ended;

		expect(body.readableEnded).toBe(true);
		expect(body.destroyed).toBe(false);
		expect(body.listenerCount('data')).toBe(0);
		expect(body.listenerCount('close')).toBe(0);
		expect(body.listenerCount('error')).toBe(1); // node-fetch's own listener
		expect(vi.getTimerCount()).toBe(0);
	});

	test('destroys the stream as soon as it exceeds 4 KiB', async () => {
		const body = new PassThrough();
		const closed = once(body, 'close');
		discardResponseBody(new Response(body));
		body.write(Buffer.alloc(4096));
		await setImmediate();
		expect(body.destroyed).toBe(false);

		body.write(Buffer.alloc(1));
		await closed;
		expect(body.destroyed).toBe(true);
		expect(body.readableEnded).toBe(false);
	});

	test('destroys an unfinished stream at 75 ms', async () => {
		vi.useFakeTimers();
		const body = new PassThrough();
		const closed = once(body, 'close');
		discardResponseBody(new Response(body));
		body.write('Accepted');
		await vi.advanceTimersByTimeAsync(74);
		expect(body.destroyed).toBe(false);

		await vi.advanceTimersByTimeAsync(1);
		await closed;
		expect(body.destroyed).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	test('destroys an errored stream and removes the drain listeners', async () => {
		const body = new PassThrough();
		const closed = new Promise<void>(resolve => body.once('close', resolve));
		discardResponseBody(new Response(body));
		body.emit('error', new Error('broken body'));
		await closed;

		expect(body.destroyed).toBe(true);
		expect(body.listenerCount('data')).toBe(0);
		expect(body.listenerCount('error')).toBe(1);
	});
});

describe('sendStatusOnly', () => {
	const args = { body: 'お知らせ', headers: { 'content-type': 'application/activity+json', digest: 'SHA-256=test', signature: 'test' } };
	let service: HttpRequestService;
	let server: Server;
	let origin: string;
	let connections: number;
	let requests: { path: string | undefined; method: string | undefined; body: string; headers: Record<string, unknown> }[];
	let response: ReturnType<typeof Promise.withResolvers<ServerResponse>>;

	beforeEach(async () => {
		connections = 0;
		requests = [];
		response = Promise.withResolvers();
		service = new HttpRequestService({ userAgent: 'Misskey delivery test' } as Config, {} as ConstructorParameters<typeof HttpRequestService>[1]);
		service.httpAgent.maxSockets = 1;
		server = createServer(async (req, res) => {
			req.setEncoding('utf8');
			let body = '';
			for await (const chunk of req) body += chunk;
			requests.push({ path: req.url, method: req.method, body, headers: req.headers });
			switch (req.url) {
				case '/accepted?':
					res.writeHead(202);
					res.flushHeaders();
					response.resolve(res);
					break;
				case '/timeout':
					response.resolve(res);
					break;
				case '/unavailable':
					res.writeHead(503, 'Try later').end('Unavailable');
					break;
				case '/see-other':
					res.writeHead(302, { location: '/empty' }).end();
					break;
				case '/temporary':
					res.writeHead(307, { location: '/empty' }).end();
					break;
				case '/loop':
					res.writeHead(307, { location: '/loop' }).end();
					break;
				default:
					res.writeHead(204).end();
			}
		});
		server.on('connection', () => connections++);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterEach(async () => {
		service.httpAgent.destroy();
		const closed = once(server, 'close');
		server.close();
		server.closeAllConnections();
		await closed;
	});

	test('returns at 202 headers and reuses the socket after the small reply and a 204', async () => {
		await expect(service.sendStatusOnly(origin + '/accepted?', args)).resolves.toBeUndefined();
		const accepted = await response.promise;
		accepted.end('Accepted');
		await service.sendStatusOnly(origin + '/empty', args);
		await service.sendStatusOnly(origin + '/empty', args);

		expect(connections).toBe(1);
		expect(requests[0]).toMatchObject({
			path: '/accepted?',
			method: 'POST',
			body: args.body,
			headers: {
				...args.headers,
				'content-length': String(Buffer.byteLength(args.body)),
				'user-agent': 'Misskey delivery test',
			},
		});
	});

	test('preserves HTTP status details and reuses the error response connection', async () => {
		const failed = service.sendStatusOnly(origin + '/unavailable', args);
		await expect(failed).rejects.toBeInstanceOf(StatusError);
		await expect(failed).rejects.toMatchObject({
			statusCode: 503,
			statusMessage: 'Try later',
			message: '503 Try later',
			isRetryable: true,
		});
		await service.sendStatusOnly(origin + '/empty', args);
		expect(connections).toBe(1);
	});

	test('aborts a request before headers and releases the agent slot', async () => {
		const failed = expect(service.sendStatusOnly(origin + '/timeout', { ...args, timeout: 250 }))
			.rejects.toMatchObject({ name: 'AbortError', type: 'aborted', message: 'The operation was aborted.' });
		const res = await response.promise;
		const closed = once(res, 'close');
		await failed;
		await closed;

		await service.sendStatusOnly(origin + '/empty', args);
		expect(connections).toBe(2);
	});

	test.each([
		['/see-other', 'GET', ''],
		['/temporary', 'POST', args.body],
	])('follows %s without replaying the original POST', async (path, method, body) => {
		await service.sendStatusOnly(origin + path, args);
		expect(requests).toMatchObject([
			{ path, method: 'POST', body: args.body },
			{ path: '/empty', method, body },
		]);
	});

	test('uses the private-address filter in production', async () => {
		vi.stubEnv('NODE_ENV', 'production');
		try {
			await expect(service.sendStatusOnly(origin + '/empty', args)).rejects.toThrow('Blocked address: 127.0.0.1');
			expect(requests).toHaveLength(0);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test('counts the native hop toward the 20-redirect limit', async () => {
		await expect(service.sendStatusOnly(origin + '/loop', args)).rejects.toMatchObject({ type: 'max-redirect' });
		expect(requests).toHaveLength(21);
	});
});

describe('metadata freshness', () => {
	test.each([
		[1_000, false, true, false],
		[86_400_000, false, true, true],
		[1_000, true, true, true],
		[1_000, true, false, true],
	])('checks the metadata lock at age %d ms (force %s, available %s)', async (age, force, lockAvailable, refresh) => {
		const instance = { id: 'instance', host: 'remote.example', infoUpdatedAt: new Date(Date.now() - age) } as MiInstance;
		const fetchOrRegister = vi.fn().mockResolvedValue(instance);
		const update = vi.fn().mockResolvedValue(undefined);
		const service = new FetchInstanceMetadataService(...[
			{},
			{
				getJson: vi.fn().mockResolvedValue({}),
				getHtml: vi.fn().mockResolvedValue('<html></html>'),
				send: vi.fn().mockResolvedValue({ ok: false }),
			},
			{ getLogger: () => ({ info: vi.fn(), succ: vi.fn(), error: vi.fn() }) },
			{ fetchOrRegister, update },
		] as unknown as ConstructorParameters<typeof FetchInstanceMetadataService>);
		const tryLock = vi.spyOn(service, 'tryLock').mockResolvedValue(lockAvailable);
		const unlock = vi.spyOn(service, 'unlock').mockResolvedValue(1);

		await service.fetchInstanceMetadata(instance, force);

		expect(tryLock).toHaveBeenCalledTimes(refresh ? 1 : 0);
		expect(unlock).toHaveBeenCalledTimes(refresh && lockAvailable ? 1 : 0);
		expect(update).toHaveBeenCalledTimes(refresh ? 1 : 0);
	});

	test('rechecks a stale snapshot after acquiring the lock', async () => {
		const instance = { host: 'remote.example', infoUpdatedAt: null } as MiInstance;
		const update = vi.fn();
		const service = new FetchInstanceMetadataService(...[
			{}, {},
			{ getLogger: () => ({}) },
			{ fetchOrRegister: vi.fn().mockResolvedValue({ ...instance, infoUpdatedAt: new Date() }), update },
		] as unknown as ConstructorParameters<typeof FetchInstanceMetadataService>);
		vi.spyOn(service, 'tryLock').mockResolvedValue(true);
		const unlock = vi.spyOn(service, 'unlock').mockResolvedValue(1);

		await service.fetchInstanceMetadata(instance);
		expect(update).not.toHaveBeenCalled();
		expect(unlock).toHaveBeenCalledWith(instance.host);
	});
});

describe('delivery failure health updates', () => {
	const host = 'remote.example';
	const job = { data: { to: `https://${host}/inbox`, isSharedInbox: true } } as Parameters<DeliverProcessorService['process']>[0];

	function setup(state: Partial<MiInstance>) {
		const instance = { id: 'instance', host, suspensionState: 'none', ...state };
		const fetchOrRegister = vi.fn().mockResolvedValue(instance);
		const fetch = vi.fn().mockResolvedValue(instance);
		const update = vi.fn().mockResolvedValue(undefined);
		const signedPost = vi.fn().mockRejectedValue(new StatusError('503 Unavailable', 503, 'Unavailable'));
		const requestSent = vi.fn();
		const logger = { error: vi.fn() };
		const service = new DeliverProcessorService(...[
			{ blockedHosts: [], enableStatsForFederatedInstances: false, enableChartsForFederatedInstances: true },
			{ find: vi.fn().mockResolvedValue([]) },
			{ isItemListedIn: () => false, normalizeHost: (host: string) => host, isDeliverSuspendedSoftware: () => false },
			{ fetch, fetchOrRegister, update },
			{},
			{ signedPost },
			{ requestSent },
			{ deliverFail: vi.fn() },
			{ deliverd: vi.fn() },
			{ logger: { createSubLogger: () => logger } },
		] as unknown as ConstructorParameters<typeof DeliverProcessorService>);
		return { service, fetchOrRegister, update, signedPost, requestSent, logger };
	}

	test.each([
		[false, null, { isNotResponding: true, notRespondingSince: expect.any(Date) }],
		[true, null, { notRespondingSince: expect.any(Date) }],
		[true, new Date(Date.now() - 1_000), undefined],
		[true, new Date(Date.now() - 7 * 86_400_000), { suspensionState: 'autoSuspendedForNotResponding' }],
	])('coalesces 128 failures (already down %s, since %s)', async (isNotResponding, notRespondingSince, changes) => {
		const { service, fetchOrRegister, update, requestSent } = setup({ isNotResponding, notRespondingSince });
		const results = await Promise.allSettled(Array.from({ length: 128 }, () => service.process(job)));
		await setImmediate();

		expect(results.map(result => result.status)).toEqual(Array(128).fill('rejected'));
		expect(fetchOrRegister).toHaveBeenCalledExactlyOnceWith(host);
		expect(requestSent.mock.calls).toEqual(Array(128).fill([host, false]));
		if (changes) expect(update).toHaveBeenCalledExactlyOnceWith('instance', changes);
		else expect(update).not.toHaveBeenCalled();
	});

	test('coalesces a burst of shared-inbox 410 responses into one write', async () => {
		const { service, fetchOrRegister, update, signedPost, requestSent } = setup({ isNotResponding: false });
		signedPost.mockRejectedValue(new StatusError('410 Gone', 410, 'Gone'));
		const results = await Promise.allSettled(Array.from({ length: 128 }, () => service.process(job)));
		await setImmediate();

		expect(results.every(result => result.status === 'rejected' && result.reason.name === 'UnrecoverableError')).toBe(true);
		expect(fetchOrRegister).toHaveBeenCalledExactlyOnceWith(host);
		expect(update).toHaveBeenCalledExactlyOnceWith('instance', {
			isNotResponding: true,
			notRespondingSince: expect.any(Date),
			suspensionState: 'goneSuspended',
		});
		expect(requestSent).toHaveBeenCalledTimes(128);
	});

	test('applies a shared-inbox 410 that arrives during the health write', async () => {
		const { service, fetchOrRegister, update, signedPost, requestSent } = setup({ isNotResponding: false });
		const write = Promise.withResolvers<void>();
		update.mockReturnValueOnce(write.promise);
		await expect(service.process(job)).rejects.toThrow('503 Unavailable');
		expect(update).toHaveBeenCalledTimes(1);

		signedPost.mockRejectedValue(new StatusError('410 Gone', 410, 'Gone'));
		await expect(service.process(job)).rejects.toMatchObject({ name: 'UnrecoverableError', message: `${host} is gone` });
		write.resolve();
		await setImmediate();

		expect(fetchOrRegister).toHaveBeenCalledExactlyOnceWith(host);
		expect(update).toHaveBeenNthCalledWith(2, 'instance', { suspensionState: 'goneSuspended' });
		expect(requestSent.mock.calls).toEqual([[host, false], [host, false]]);
	});

	test('retries the health write after the previous write fails', async () => {
		const { service, update, logger } = setup({ isNotResponding: false });
		update.mockRejectedValueOnce(new Error('write failed'));

		await expect(service.process(job)).rejects.toThrow('503 Unavailable');
		await expect(service.process(job)).rejects.toThrow('503 Unavailable');
		expect(update).toHaveBeenCalledTimes(2);
		expect(logger.error).toHaveBeenCalledTimes(1);
	});
});
