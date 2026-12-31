/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import Fastify from 'fastify';
import { ApiCallService } from '@/server/api/ApiCallService.js';
import { ApiServerService } from '@/server/api/ApiServerService.js';
import { MiUser, type MiLocalUser } from '@/models/User.js';
import { MiAccessToken } from '@/models/AccessToken.js';
import RecapEndpoint from '@/server/api/endpoints/recap/2026.js';
import type { AttachmentFile } from '@/server/api/endpoint-base.js';

describe('API wildcard dispatch', () => {
	const app = Fastify({ routerOptions: { maxParamLength: 1024 } });
	const origin = 'https://misskey.example';
	const authenticate = vi.fn<() => Promise<[MiLocalUser | null, MiAccessToken | null]>>().mockResolvedValue([null, null]);
	const startSpan = vi.fn((_name: string, callback: () => unknown) => callback());
	const exec = vi.fn(async (_data: unknown, _user: unknown, _token: unknown, file?: AttachmentFile) => {
		return { name: file?.name, content: file && await readFile(file.path, 'utf8') };
	});
	const apiCallService = new ApiCallService(
		{} as never,
		{} as never,
		{ fetch: async () => ({}) } as never,
		{ authenticate } as never,
		{} as never,
		{
			getUserPolicies: async () => ({ maxFileSizeMb: 1, rateLimitFactor: 0, canCreateContent: true }),
			getUserRoles: async () => [],
		} as never,
		{ logger: {} } as never,
		{ startSpan } as never,
	);

	const server = new ApiServerService(
		{ get: (key: string) => key === 'ep:recap/2026' ? new RecapEndpoint({ url: origin }) : ({
			exec: key === 'ep:drive/files/create' ? exec : async (params: unknown) => ({ endpoint: key.slice(3), params }),
		}) } as never,
		{ url: origin, maxFileSize: 32 } as never,
		{ find: async () => [{ host: 'peer.example' }] } as never,
		{ findOneBy: async ({ session }: { session: string }) => {
			expect(session).toBe('abc/def');
			return null;
		} } as never,
		{} as never,
		apiCallService,
		{
			signup: () => ({ route: 'signup' }),
			signupPending: () => ({ route: 'signup-pending' }),
		} as never,
		{ signin: () => ({ route: 'signin-flow' }) } as never,
		{ signin: () => ({ route: 'signin-with-passkey' }) } as never,
	);

	beforeAll(async () => {
		app.register(server.createServer, { prefix: '/api' });
		app.get('*', () => 'client fallback');
		app.post('/api/emojis', () => ({ route: 'static override' }));
		await app.ready();
	});

	afterAll(async () => {
		apiCallService.dispose();
		await app.close();
	});

	test.each(['signup', 'signup-pending', 'signin-flow', 'signin-with-passkey'])('keeps the static /api/%s route', async (route) => {
		const response = await app.inject({ method: 'POST', url: '/api/' + route, headers: { origin } });
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ route });
		expect(response.headers['access-control-allow-origin']).toBe(origin);
		expect(response.headers['access-control-allow-credentials']).toBe('true');
	});

	test('limits the year in review context to a native GET without parameters', async () => {
		const url = '/api/recap/2026';
		const headers = { authorization: 'Bearer native-session' };
		const me = Object.assign(new MiUser({}), { id: 'user-1', host: null, uri: null });
		expect((await app.inject({ method: 'POST', url, headers })).statusCode).toBe(405);
		expect((await app.inject({ url: url + '?i=token' })).statusCode).toBe(400);
		expect((await app.inject({ url: url + '?id=user-2', headers })).statusCode).toBe(400);
		const anonymous = await app.inject({ url });
		expect(anonymous.statusCode).toBe(401);
		expect(anonymous.headers['www-authenticate']).toBe('Bearer realm="Misskey"');
		expect((await app.inject({ url, headers: { ...headers, 'content-length': '2' }, payload: '{}' })).statusCode).toBe(400);
		expect((await app.inject({ url, headers: { ...headers, 'transfer-encoding': 'chunked' } })).statusCode).toBe(400);
		authenticate.mockResolvedValueOnce([me, new MiAccessToken()]);
		expect((await app.inject({ url, headers })).statusCode).toBe(403);
		const now = Date.parse('2027-01-01T12:00:00+09:00');
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		try {
			authenticate.mockResolvedValue([me, null]);
			vi.stubEnv('MK_RECAP_ENABLED', '0');
			expect((await app.inject({ url, headers })).statusCode).toBe(410);
			vi.stubEnv('MK_RECAP_ENABLED', '1');
			vi.stubEnv('MK_RECAP_AUDIENCE', 'preview');
			vi.stubEnv('MK_RECAP_TESTERS', 'user-2');
			vi.stubEnv('MK_RECAP_APP_ORIGIN', origin);
			vi.stubEnv('MK_RECAP_WORKER_ORIGIN', 'https://worker.example');
			vi.stubEnv('MK_RECAP_OPEN_AT', '2027-01-01T00:00:00+09:00');
			vi.stubEnv('MK_RECAP_CLOSE_AT', '2027-01-08T00:00:00+09:00');
			vi.stubEnv('MK_RECAP_LOCAL_KEY', 'l'.repeat(43));
			vi.stubEnv('MK_RECAP_SERVICE_ID', 'service-1');
			expect((await app.inject({ url, headers })).statusCode).toBe(410);
			vi.stubEnv('MK_RECAP_TESTERS', 'user-1,user-2');
			const reply = await app.inject({ url, headers });
			expect(reply.statusCode).toBe(200);
			expect(reply.headers['cache-control']).toContain('no-store');
			expect(reply.json()).toMatchObject({ origin: 'https://worker.example', serverTime: now });
			expect(reply.json().subject).toMatch(/^[a-zA-Z0-9_-]{43}$/);
			expect(reply.json()).not.toHaveProperty('grant');
			expect(reply.body).not.toContain(me.id);
		} finally {
			vi.unstubAllEnvs();
			clock.mockRestore();
			authenticate.mockResolvedValue([null, null]);
		}
	});

	test('prefers a static route even when the wildcard has a matching endpoint', async () => {
		const post = await app.inject({ method: 'POST', url: '/api/emojis' });
		expect(post.json()).toEqual({ route: 'static override' });
		const get = await app.inject('/api/emojis');
		expect(get.json()).toEqual({ endpoint: 'emojis', params: {} });
	});

	test('keeps special GET, parametric POST, and cache clearing routes', async () => {
		const peers = await app.inject('/api/v1/instance/peers');
		expect(peers.json()).toEqual(['peer.example']);
		const check = await app.inject({ method: 'POST', url: '/api/miauth/abc%2Fdef/check' });
		expect(check.json()).toEqual({ ok: false });
		const clear = await app.inject({ method: 'POST', url: '/api/clear-browser-cache' });
		expect(clear.statusCode).toBe(204);
		expect(clear.headers['clear-site-data']).toContain('"cache"');
	});

	test.each(['POST', 'PUT', 'DELETE'] as const)('dispatches %s JSON through the shared route', async (method) => {
		expect(app.hasRoute({ method, url: '/api/meta' })).toBe(false);
		const response = await app.inject({ method, url: '/api/meta', payload: { detail: true } });
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ endpoint: 'meta', params: { detail: true } });
		expect(startSpan).toHaveBeenCalledWith('API: meta', expect.any(Function));
	});

	test('dispatches GET query parameters and preserves URL decoding', async () => {
		const response = await app.inject('/%61pi/%6deta?detail=false&example=yes%2Fno');
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ endpoint: 'meta', params: { detail: false, example: 'yes/no' } });
	});

	test('rejects GET with an empty 405 when allowGet is false', async () => {
		const response = await app.inject('/api/notes/create');
		expect(response.statusCode).toBe(405);
		expect(response.body).toBe('');
	});

	test.each(['/api/does-not-exist', '/api/meta/', '/api/notes%2Fcreate', '/api/me%2574a'])('returns the API 404 for GET %s', async (url) => {
		const response = await app.inject(url);
		expect(response.statusCode).toBe(404);
		expect(response.json()).toEqual({
			error: {
				message: 'Unknown API endpoint.',
				code: 'UNKNOWN_API_ENDPOINT',
				id: '2ca3b769-540a-4f08-9dd5-b5a825b6d0f1',
				kind: 'client',
			},
		});
	});

	test('preserves the default POST 404 and the empty HEAD response for unknown endpoints', async () => {
		const url = '/api/does-not-exist';
		const post = await app.inject({ method: 'POST', url, headers: { origin }, payload: {} });
		expect(post.statusCode).toBe(404);
		expect(post.json()).toEqual({ message: `Route POST:${url} not found`, error: 'Not Found', statusCode: 404 });
		expect(post.headers['access-control-allow-origin']).toBeUndefined();
		expect(post.headers['cache-control']).toBeUndefined();
		const head = await app.inject({ method: 'HEAD', url });
		expect(head.statusCode).toBe(404);
		expect(head.body).toBe('');
		expect(await app.inject('/api')).toHaveProperty('body', 'client fallback');
	});

	test.each(['/api/meta', '/api/does-not-exist'])('supports CORS preflight for %s', async (url) => {
		const response = await app.inject({
			method: 'OPTIONS',
			url,
			headers: { origin, 'access-control-request-method': 'POST' },
		});
		expect(response.statusCode).toBe(204);
		expect(response.headers['access-control-allow-origin']).toBe('*');
		expect(response.headers['access-control-allow-methods']).toContain('POST');
	});

	test('keeps JSON parser limits and error handling', async () => {
		const tooLarge = await app.inject({ method: 'POST', url: '/api/meta', payload: { text: 'a'.repeat(1024 * 1024) } });
		expect(tooLarge.statusCode).toBe(413);
		expect(tooLarge.json()).toHaveProperty('code', 'FST_ERR_CTP_BODY_TOO_LARGE');
		const invalid = await app.inject({
			method: 'POST',
			url: '/api/does-not-exist',
			headers: { 'content-type': 'application/json' },
			payload: '{',
		});
		expect(invalid.statusCode).toBe(400);
		expect(invalid.json()).toHaveProperty('code', 'FST_ERR_CTP_INVALID_JSON_BODY');
	});

	test('keeps the separate upload parser limit when Fastify uses a custom default', async () => {
		const customApp = Fastify({ bodyLimit: 32 });
		customApp.register(server.createServer, { prefix: '/api' });
		const payload = { text: 'a'.repeat(32) };
		try {
			const regular = await customApp.inject({ method: 'POST', url: '/api/meta', payload });
			expect(regular.statusCode).toBe(200);
			const upload = await customApp.inject({ method: 'POST', url: '/api/drive/files/create', payload });
			expect(upload.statusCode).toBe(413);
			expect(upload.json()).toHaveProperty('code', 'FST_ERR_CTP_BODY_TOO_LARGE');
		} finally {
			await customApp.close();
		}
	});

	test('streams multipart uploads and enforces the configured file size limit', async () => {
		authenticate.mockResolvedValue([{ id: 'uploader' } as MiLocalUser, null]);
		try {
			const upload = (content: string) => app.inject({
				method: 'POST',
				url: '/api/drive/files/create',
				headers: { 'content-type': 'multipart/form-data; boundary=upload' },
				payload: [
					'--upload',
					'Content-Disposition: form-data; name="file"; filename="test.txt"',
					'Content-Type: text/plain',
					'',
					content,
					'--upload--',
					'',
				].join('\r\n'),
			});

			const response = await upload('the file');
			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ name: 'test.txt', content: 'the file' });
			const tooLarge = await upload('a'.repeat(33));
			expect(tooLarge.statusCode).toBe(413);
			const missingFile = await app.inject({ method: 'POST', url: '/api/drive/files/create', payload: {} });
			expect(missingFile.statusCode).toBe(400);
		} finally {
			authenticate.mockResolvedValue([null, null]);
		}
	});
});

describe('API user IP histories', () => {
	function createService() {
		const query = {
			insert: vi.fn().mockReturnThis(),
			values: vi.fn().mockReturnThis(),
			orIgnore: vi.fn().mockReturnThis(),
			execute: vi.fn().mockResolvedValue(undefined),
		};
		const service = new ApiCallService(
			{} as never,
			{ createQueryBuilder: () => query } as never,
			{ fetch: async () => ({ enableIpLogging: true }) } as never,
			{} as never,
			{} as never,
			{} as never,
			{ logger: {} } as never,
			{} as never,
		);
		return {
			service,
			query,
			histories: service['userIpHistories'],
			logIp: (id: string, ip: string) => service['logIp']({ ip } as never, { id } as never),
		};
	}

	test('evicts the oldest user at 20,000 entries', async () => {
		const { service, histories, logIp } = createService();
		try {
			for (let id = 0; id <= 20_000; id++) {
				await logIp(String(id), '192.0.2.1');
			}
			expect(histories.size).toBe(20_000);
			expect(histories.has('0')).toBe(false);
			expect(histories.has('1')).toBe(true);
			expect(histories.has('20000')).toBe(true);
		} finally {
			service.dispose();
		}
	});

	test('evicts the oldest IP at 32 entries and deduplicates cached IPs', async () => {
		const { service, query, histories, logIp } = createService();
		try {
			for (let ip = 1; ip <= 33; ip++) {
				await logIp('user', '192.0.2.' + ip);
			}
			expect(histories.get('user')?.size).toBe(32);
			expect(histories.get('user')?.has('192.0.2.1')).toBe(false);
			expect(histories.get('user')?.has('192.0.2.33')).toBe(true);
			await logIp('user', '192.0.2.33');
			expect(query.execute).toHaveBeenCalledTimes(33);
			await logIp('user', '192.0.2.1');
			expect(query.execute).toHaveBeenCalledTimes(34);
		} finally {
			service.dispose();
		}
	});

	test('unrefs the timer, clears hourly, and shuts down with no entries or timer', async () => {
		vi.useFakeTimers();
		const { service, histories, logIp } = createService();
		try {
			expect(service['userIpHistoriesClearIntervalId']?.hasRef()).toBe(false);
			await logIp('user', '192.0.2.1');
			vi.advanceTimersByTime(60 * 60 * 1000);
			expect(histories.size).toBe(0);
			await logIp('user', '192.0.2.1');
			const pending = logIp('other', '192.0.2.1');
			service.onApplicationShutdown();
			await pending;
			expect(histories.size).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			service.dispose();
			vi.useRealTimers();
		}
	});
});
