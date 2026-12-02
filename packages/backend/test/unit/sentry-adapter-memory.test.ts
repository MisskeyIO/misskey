/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createServer, request } from 'node:http';
import { types } from 'node:util';
import { once } from 'node:events';
import { getClient, getDefaultIntegrations, getIsolationScope } from '@sentry/node';
import { describe, expect, test, vi } from 'vitest';
import { SentryTelemetryAdapter } from '@/core/telemetry/adapters/SentryTelemetryAdapter.js';
import { pickLogRequestHeaders } from '@/server/api/endpoints/i.js';
import type { IncomingMessage } from 'node:http';

vi.mock('@/core/entities/UserEntityService.js', () => ({ UserEntityService: class {} }));
vi.mock('@/core/LoggerService.js', () => ({ LoggerService: class {} }));

describe('Sentry telemetry HTTP instrumentation', () => {
	test('keeps HTTP instrumentation without patching the unsampled request body stream', async () => {
		const adapter = await SentryTelemetryAdapter.create({
			enableNodeProfiling: false,
			options: {
				dsn: 'https://test@example.test/1',
				tracesSampleRate: 0,
				transport: () => ({
					send: async () => ({ statusCode: 200 }),
					flush: async () => true,
				}),
			},
		});
		let bodyCapturePatchedStream: boolean | undefined;
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on('data', (chunk: Buffer) => chunks.push(chunk));
			req.on('end', () => {
				const normalizedRequest = getIsolationScope().getScopeData().sdkProcessingMetadata.normalizedRequest;
				res.end(JSON.stringify({
					bodyCapturePatchedStream,
					method: normalizedRequest?.method,
					capturedBody: normalizedRequest?.data,
					receivedBody: Buffer.concat(chunks).toString(),
				}));
			});
		});

		try {
			expect(getDefaultIntegrations({ tracesSampleRate: 0 }).map(({ name }) => name)).toContain('Express');
			const client = getClient();
			expect(client?.getIntegrationByName('Express')).toBeUndefined();
			for (const name of ['Http', 'Fastify', 'Postgres', 'Redis', 'NodeFetch', 'OnUncaughtException', 'OnUnhandledRejection', 'RequestData']) {
				expect(client?.getIntegrationByName(name)?.name).toBe(name);
			}

			// This hook runs after the body capture decision and before tracing binds the stream.
			client?.on('httpServerRequest', (request) => {
				const req = request as IncomingMessage;
				bodyCapturePatchedStream = types.isProxy(req.on) || types.isProxy(req.removeListener);
			});

			server.listen(0, '127.0.0.1');
			await once(server, 'listening');
			const address = server.address();
			if (address == null || typeof address === 'string') throw new Error('Expected a TCP server address');

			const body = JSON.stringify({ data: 'x'.repeat(8192) });
			const result = await new Promise<string>((resolve, reject) => {
				const req = request({
					host: '127.0.0.1',
					port: address.port,
					path: '/test',
					method: 'POST',
					headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
				}, (res) => {
					const chunks: Buffer[] = [];
					res.on('data', (chunk: Buffer) => chunks.push(chunk));
					res.on('error', reject);
					res.on('end', () => resolve(Buffer.concat(chunks).toString()));
				});
				req.on('error', reject);
				req.end(body);
			});

			expect(JSON.parse(result)).toEqual({
				bodyCapturePatchedStream: false,
				method: 'POST',
				receivedBody: body,
			});
		} finally {
			try {
				if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
			} finally {
				await adapter.shutdown();
			}
		}
	});
});

describe('API log request headers', () => {
	test('only retains the diagnostic allowlist', () => {
		const diagnosticHeaders = {
			'user-agent': 'test-agent',
			'cf-ray': 'test-ray',
			'cf-ipcountry': 'JP',
			'x-client-transaction-id': 'transaction-id',
			origin: 'https://example.test',
			referer: 'https://example.test/',
		};
		const headers = {
			...diagnosticHeaders,
			cookie: 'session=secret',
			authorization: 'Bearer secret',
			'proxy-authorization': 'Basic secret',
			'sec-ch-ua': 'Browser',
			'accept-language': 'ja',
			baggage: 'sentry-trace_id=test',
		};

		expect(pickLogRequestHeaders(headers)).toEqual(diagnosticHeaders);
	});

	test('omits missing headers and preserves absent header input', () => {
		expect(pickLogRequestHeaders({ cookie: 'session=secret' })).toEqual({});
		expect(pickLogRequestHeaders({ 'cf-ray': 'test-ray' })).toEqual({ 'cf-ray': 'test-ray' });
		expect(pickLogRequestHeaders(null)).toBeNull();
		expect(pickLogRequestHeaders()).toBeUndefined();
	});
});
