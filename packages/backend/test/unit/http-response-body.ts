/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { promises as dns } from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { Gunzip, gzipSync } from 'node:zlib';
import forge from 'node-forge';
import { afterEach, assert, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { ApRequestService } from '@/core/activitypub/ApRequestService.js';
import { validateContentTypeSetAsActivityPub } from '@/core/activitypub/misc/validator.js';
import { discardResponseBody, HttpRequestService } from '@/core/HttpRequestService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { genRsaKeyPair } from '@/misc/gen-key-pair.js';
import type { Config } from '@/config.js';
import type { UserKeypairService } from '@/core/UserKeypairService.js';
import type { MiMeta } from '@/models/Meta.js';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Agent as HttpsAgent } from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';

describe('HTTP response body lifecycle', () => {
	const payload = { message: 'hello' };
	const gzip = gzipSync(JSON.stringify(payload));
	const largeGzip = gzipSync(Buffer.alloc(4 * 1024 * 1024, 97));
	const config = { url: 'https://local.example', userAgent: 'Misskey test' } as Config;
	const utilityService = new UtilityService(config, {} as MiMeta);
	let keypair: Awaited<ReturnType<typeof genRsaKeyPair>>;
	let service: HttpRequestService;
	let server: Server;
	let url: string;
	let connections: number;
	let closed: Set<string>;

	beforeAll(async () => {
		keypair = await genRsaKeyPair();
	});

	function handleRequest(req: IncomingMessage, res: ServerResponse) {
		req.resume();
		res.setHeader('Content-Encoding', 'gzip');
		res.setHeader('Content-Type', 'application/json');
		const path = req.url;
		assert(path);
		if (path.startsWith('/stall/')) {
			res.statusCode = Number(path.split('/').at(-1));
			res.once('close', () => closed.add(path));
			// Leave the response pending after sending gzip data, so reuse would block.
			res.write(largeGzip.subarray(0, -8));
		} else if (path === '/invalid-gzip') {
			res.end('invalid gzip data');
		} else {
			res.statusCode = path === '/not-ok' ? 503 : 200;
			res.end(gzip);
		}
	}

	beforeEach(async () => {
		connections = 0;
		closed = new Set();
		server = createServer(handleRequest);
		server.on('connection', () => connections++);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		service = new HttpRequestService(config, utilityService);
		service.httpAgent.maxSockets = 1;
	});

	afterEach(async () => {
		service.httpAgent.destroy();
		const stopped = once(server, 'close');
		server.close();
		server.closeAllConnections();
		await stopped;
	});

	function createApService() {
		const userKeypairService = {
			getUserKeypair: async userId => ({ ...keypair, userId, user: null }),
		} as UserKeypairService;
		return new ApRequestService(config, userKeypairService, service, new LoggerService(), utilityService);
	}

	async function expectDiscarded(path: string, origin = url) {
		await vi.waitFor(() => expect(closed.has(path)).toBe(true));
		const next = await service.send(origin, { timeout: 1000 });
		expect(await next.json()).toEqual(payload);
		expect(connections).toBe(2);
	}

	test('discardResponseBody closes the Gunzip stream and releases the agent slot', async () => {
		const path = '/stall/200';
		const res = await service.send(url + path);
		const body = res.body as Gunzip;
		expect(body).toBeInstanceOf(Gunzip);
		const done = once(body, 'close');
		discardResponseBody(res);
		await done;
		expect(body.destroyed).toBe(true);
		expect(body.readableEnded).toBe(false);
		await expectDiscarded(path);
	});

	test('discardResponseBody releases the HTTPS keep-alive agent slot for a stalled gzip response', async () => {
		const ip = '127.0.0.1';
		const cert = forge.pki.createCertificate();
		cert.publicKey = forge.pki.publicKeyFromPem(keypair.publicKey);
		cert.validity.notAfter = new Date(Date.now() + 60_000);
		const subject = [{ name: 'commonName', value: ip }];
		cert.setSubject(subject);
		cert.setIssuer(subject);
		cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip }] }]);
		cert.sign(forge.pki.privateKeyFromPem(keypair.privateKey), forge.md.sha256.create());
		const pem = forge.pki.certificateToPem(cert);

		const agent = service.httpsAgent as HttpsAgent;
		agent.options.ca = pem;
		agent.maxSockets = 1;
		const httpsServer = createHttpsServer({ key: keypair.privateKey, cert: pem }, handleRequest);
		httpsServer.on('secureConnection', () => connections++);
		try {
			httpsServer.listen(0, ip);
			await once(httpsServer, 'listening');
			const origin = `https://${ip}:${(httpsServer.address() as AddressInfo).port}`;
			const path = '/stall/200';
			const res = await service.send(origin + path);
			const body = res.body as Gunzip;
			expect(body).toBeInstanceOf(Gunzip);
			const done = once(body, 'close');
			discardResponseBody(res);
			await done;
			expect(body.readableEnded).toBe(false);
			await expectDiscarded(path, origin);
			expect(await (await service.send(origin)).json()).toEqual(payload);
			await service.sendStatusOnly(origin, { body: '{}', headers: {} });
			await service.sendStatusOnly(origin, { body: '{}', headers: {} });
			expect(connections).toBe(2);
		} finally {
			agent.destroy();
			const stopped = once(httpsServer, 'close');
			httpsServer.close();
			httpsServer.closeAllConnections();
			await stopped;
		}
	});

	test('discarding a malformed gzip response does not emit an unhandled error', async () => {
		const res = await service.send(url + '/invalid-gzip');
		const body = res.body as Gunzip;
		const done = new Promise<void>(resolve => body.once('close', resolve));
		discardResponseBody(res);
		await done;
		expect(body.destroyed).toBe(true);
		expect(await (await service.send(url)).text()).toBe(JSON.stringify(payload));
	});

	test('signedPost discards the response after accepting its status', async () => {
		const path = '/stall/202';
		await expect(createApService().signedPost({ id: 'sender' }, url + path, payload)).resolves.toBeUndefined();
		await expectDiscarded(path);
	});

	test('signedGet discards the response when its content type is invalid', async () => {
		const path = '/stall/200';
		await expect(createApService().signedGet(url + path, { id: 'sender' })).rejects.toThrow('Validate content type of AP response');
		await expectDiscarded(path);
	});

	test.each([500, 503, 404])('send releases the connection when it throws HTTP %i', async status => {
		const path = `/stall/${status}`;
		await expect(service.send(url + path)).rejects.toMatchObject({ statusCode: status });
		await expectDiscarded(path);
	});

	test('send releases the connection when a validator throws', async () => {
		const path = '/stall/200';
		await expect(service.send(url + path, {}, {
			throwErrorWhenResponseNotOk: true,
			validators: [validateContentTypeSetAsActivityPub],
		})).rejects.toThrow('Validate content type of AP response');
		await expectDiscarded(path);
	});

	test('callers can read JSON and text and reuse the connection', async () => {
		const json = await service.send(url);
		expect(await json.json()).toEqual(payload);
		const text = await service.send(url);
		expect(await text.text()).toBe(JSON.stringify(payload));
		expect(connections).toBe(1);
	});

	test('callers can read non-2xx bodies after opting out of status errors', async () => {
		const res = await service.send(url + '/not-ok', {}, { throwErrorWhenResponseNotOk: false });
		expect(res.status).toBe(503);
		expect(await res.json()).toEqual(payload);
	});

	test('the deadline stays active after headers while reading a stalled body', async () => {
		const res = await service.send(url + '/stall/200', { timeout: 1000 });
		await expect(res.text()).rejects.toMatchObject({ name: 'AbortError' });
		await expectDiscarded('/stall/200');
	});

	test.each(['consumed', 'discarded', 'status error', 'fetch error'] as const)('clears the request timer when the response is %s', async outcome => {
		const scheduled = vi.spyOn(globalThis, 'setTimeout');
		const cleared = vi.spyOn(globalThis, 'clearTimeout');
		const timeout = 30_123;
		if (outcome === 'fetch error') {
			await expect(service.send('invalid URL', { timeout })).rejects.toThrow();
		} else if (outcome === 'status error') {
			await expect(service.send(url + '/stall/500', { timeout })).rejects.toMatchObject({ statusCode: 500 });
		} else {
			const res = await service.send(url + (outcome === 'discarded' ? '/stall/200' : ''), { timeout });
			assert(res.body);
			const done = once(res.body, 'close');
			if (outcome === 'discarded') discardResponseBody(res);
			else await res.text();
			await done;
		}

		const timerIndex = scheduled.mock.calls.findIndex(([, ms]) => ms === timeout);
		expect(timerIndex).toBeGreaterThanOrEqual(0);
		expect(cleared).toHaveBeenCalledWith(scheduled.mock.results[timerIndex].value);
	});
});

describe('HTTP agent and DNS bounds', () => {
	test.each([undefined, 'http://proxy.example:8080'])('limits native, filtered and proxy pools (proxy %s)', proxy => {
		const service = new HttpRequestService({ proxy } as Config, {} as UtilityService);
		for (const protocol of ['http:', 'https:']) {
			const url = new URL(protocol + '//remote.example');
			const agents = [
				service.getAgentByUrl(url),
				service.getAgentByUrl(url, true),
				service.getAgentByUrl(url, true, true),
			];
			for (const agent of agents) {
				expect(agent).toHaveProperty('keepAlive', true);
				expect(agent.maxSockets).toBe(512);
				expect(agent.maxTotalSockets).toBe(2048);
				expect(agent.maxFreeSockets).toBe(16);
				agent.destroy();
			}
		}
	});

	test.each(['idle', 'busy'])('drains the second-origin proxy queue with a %s first tunnel', async state => {
		const firstRequest = Promise.withResolvers<ServerResponse>();
		const originA = createServer((req, res) => {
			if (req.url === '/held') firstRequest.resolve(res);
			else res.end('origin A');
		});
		const originB = createServer((_req, res) => res.end('origin B'));
		const proxy = createServer();
		const tunnels = new Set<Duplex>();
		proxy.on('connect', (req, socket, head) => {
			tunnels.add(socket);
			const target = new URL(`http://${req.url}`);
			const upstream = connect(Number(target.port), target.hostname);
			upstream.on('error', () => socket.destroy());
			socket.on('error', () => upstream.destroy());
			upstream.once('close', () => socket.destroy());
			socket.once('close', () => {
				upstream.destroy();
				tunnels.delete(socket);
			});
			upstream.once('connect', () => {
				socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
				if (head.length) upstream.write(head);
				socket.pipe(upstream).pipe(socket);
			});
		});
		const servers = [originA, originB, proxy];
		for (const server of servers) server.listen(0, '127.0.0.1');
		await Promise.all(servers.map(server => once(server, 'listening')));
		const urlOf = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const service = new HttpRequestService({ proxy: urlOf(proxy), userAgent: 'Misskey test' } as Config, {} as UtilityService);
		const agent = service.httpAgent;
		agent.maxSockets = 1;
		agent.maxTotalSockets = 1;

		try {
			await service.sendStatusOnly(urlOf(originA), { body: '{}', headers: {} });
			await vi.waitFor(() => expect(Object.values(agent.freeSockets).flat()).toHaveLength(1));
			const idle = Object.values(agent.freeSockets).flat().at(0);
			assert(idle);
			expect(idle.destroyed).toBe(false);
			expect(tunnels.size).toBe(1);

			let busyBody: Promise<string> | undefined;
			let heldResponse: ServerResponse | undefined;
			if (state === 'busy') {
				busyBody = service.send(urlOf(originA) + '/held').then(res => res.text());
				heldResponse = await firstRequest.promise;
			} else {
				// Exercise automatic idle eviction without waiting for the production timeout.
				idle.setTimeout(100);
			}

			const second = service.send(urlOf(originB), { timeout: 2000 }).then(res => res.text());
			expect(Object.values(agent.requests).flat()).toHaveLength(1);
			heldResponse?.end('origin A');
			await expect(second).resolves.toBe('origin B');
			if (busyBody) await expect(busyBody).resolves.toBe('origin A');
			expect(Object.keys(agent.requests)).toEqual([]);
		} finally {
			agent.destroy();
			const closing = servers.map(server => new Promise<void>(resolve => server.close(() => resolve())));
			for (const tunnel of tunnels) tunnel.destroy();
			for (const server of servers) server.closeAllConnections();
			await Promise.all(closing);
		}
	});

	test('evicts old hostnames at capacity and expires positive DNS results at five minutes', async () => {
		vi.useFakeTimers();
		try {
			const resolve4 = vi.spyOn(dns.Resolver.prototype, 'resolve4').mockResolvedValue([{ address: '192.0.2.1', ttl: 3600 }] as never);
			vi.spyOn(dns.Resolver.prototype, 'resolve6').mockRejectedValue(Object.assign(new Error('no AAAA'), { code: 'ENODATA' }));
			const service = new HttpRequestService({} as Config, {} as UtilityService);
			const lookup = (service.httpAgent as HttpsAgent).options.lookup as LookupFunction;
			const resolveHost = (host: string) => new Promise<string | import('node:dns').LookupAddress[]>((resolve, reject) => {
				lookup(host, { family: 4 }, (error, address) => error ? reject(error) : resolve(address));
			});

			await resolveHost('host0.example');
			await Promise.all(Array.from({ length: 4095 }, (_, i) => resolveHost(`host${i + 1}.example`)));
			await resolveHost('host4096.example');
			expect(resolve4).toHaveBeenCalledTimes(4097);
			expect(await resolveHost('host4096.example')).toBe('192.0.2.1');
			expect(resolve4).toHaveBeenCalledTimes(4097);
			await resolveHost('host0.example');
			expect(resolve4).toHaveBeenCalledTimes(4098);

			await vi.advanceTimersByTimeAsync(301_000);
			await resolveHost('host4096.example');
			expect(resolve4).toHaveBeenCalledTimes(4099);
		} finally {
			vi.useRealTimers();
		}
	});
});
