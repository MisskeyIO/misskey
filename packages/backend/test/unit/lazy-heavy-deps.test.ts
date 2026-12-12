/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, test, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import type { ClientServerService } from '@/server/web/ClientServerService.js';

afterEach(() => {
	vi.doUnmock('juice');
	vi.doUnmock('nodemailer');
	vi.doUnmock('@simplewebauthn/server');
	vi.doUnmock('@simplewebauthn/server/helpers');
	vi.doUnmock('@/server/api/openapi/gen-spec.js');
	vi.doUnmock('@bull-board/api');
	vi.unstubAllEnvs();
	vi.resetModules();
});

test('email loads Juice only when enabled and retries a failed load', async () => {
	const unavailable = vi.fn(() => { throw new Error('Juice unavailable'); });
	const sendMail = vi.fn().mockResolvedValue({ messageId: 'message' });
	vi.doMock('juice', unavailable);
	vi.doMock('nodemailer', () => ({ createTransport: () => ({ sendMail }) }));

	const { EmailService } = await import('@/core/EmailService.js');
	const meta = mockDeep<ConstructorParameters<typeof EmailService>[1]>({ enableEmail: false });
	const logger = mockDeep<ConstructorParameters<typeof EmailService>[4]>();
	logger.getLogger.mockReturnValue(mockDeep());
	const service = new EmailService(mockDeep(), meta, mockDeep(), mockDeep(), logger, mockDeep(), mockDeep());
	const send = () => service.sendEmail('admin@example.test', 'Subject', '<p>Body</p>', 'Body');

	await send();
	expect(unavailable).not.toHaveBeenCalled();

	meta.enableEmail = true;
	await expect(Promise.allSettled([send(), send()])).resolves.toEqual([
		{ status: 'rejected', reason: expect.any(Error) },
		{ status: 'rejected', reason: expect.any(Error) },
	]);
	expect(unavailable).toHaveBeenCalledTimes(1);
	expect(sendMail).not.toHaveBeenCalled();

	const inline = vi.fn((html: string) => html);
	vi.doMock('juice', () => ({ default: inline }));
	await send();
	expect(inline).toHaveBeenCalledWith(expect.stringContaining('<p>Body</p>'));
	expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ html: expect.stringContaining('<p>Body</p>') }));
});

test('WebAuthn loads the server and helpers on demand and retries failed loads', async () => {
	const unavailableServer = vi.fn(() => { throw new Error('WebAuthn unavailable'); });
	const unavailableHelpers = vi.fn(() => { throw new Error('WebAuthn helpers unavailable'); });
	vi.doMock('@simplewebauthn/server', unavailableServer);
	vi.doMock('@simplewebauthn/server/helpers', unavailableHelpers);

	const { WebAuthnService } = await import('@/core/WebAuthnService.js');
	const config = mockDeep<ConstructorParameters<typeof WebAuthnService>[0]>({
		url: 'https://example.test',
		hostname: 'example.test',
		host: 'example.test',
	});
	const redis = mockDeep<ConstructorParameters<typeof WebAuthnService>[2]>();
	const keys = mockDeep<ConstructorParameters<typeof WebAuthnService>[3]>();
	keys.findBy.mockResolvedValue([]);
	const service = new WebAuthnService(config, mockDeep(), redis, keys, mockDeep(), mockDeep());

	expect(service.getRelyingParty().rpId).toBe('example.test');
	expect(unavailableServer).not.toHaveBeenCalled();
	expect(unavailableHelpers).not.toHaveBeenCalled();

	const first = service.initiateSignInWithPasskeyAuthentication('first');
	const second = service.initiateSignInWithPasskeyAuthentication('second');
	await expect(Promise.allSettled([first, second])).resolves.toEqual([
		{ status: 'rejected', reason: expect.any(Error) },
		{ status: 'rejected', reason: expect.any(Error) },
	]);
	expect(unavailableServer).toHaveBeenCalledTimes(1);
	expect(unavailableHelpers).not.toHaveBeenCalled();

	const generateRegistrationOptions = vi.fn().mockResolvedValue({ challenge: 'registration' });
	const generateAuthenticationOptions = vi.fn().mockResolvedValue({ challenge: 'authentication' });
	vi.doMock('@simplewebauthn/server', () => ({ generateRegistrationOptions, generateAuthenticationOptions }));
	await expect(service.initiateSignInWithPasskeyAuthentication('retry')).resolves.toEqual({ challenge: 'authentication' });
	expect(redis.setex).toHaveBeenCalledWith('webauthn:challenge:retry', 90, 'authentication');
	expect(unavailableHelpers).not.toHaveBeenCalled();

	await expect(service.initiateRegistration('user-id', 'user')).rejects.toThrow();
	expect(unavailableHelpers).toHaveBeenCalledTimes(1);
	const userId = new Uint8Array([1, 2, 3]);
	const fromUTF8String = vi.fn().mockReturnValue(userId);
	vi.doMock('@simplewebauthn/server/helpers', () => ({ isoUint8Array: { fromUTF8String } }));
	await expect(service.initiateRegistration('user-id', 'user')).resolves.toEqual({ challenge: 'registration' });
	expect(fromUTF8String).toHaveBeenCalledWith('user-id');
	expect(generateRegistrationOptions).toHaveBeenCalledWith(expect.objectContaining({ userID: userId }));
	expect(redis.setex).toHaveBeenCalledWith('webauthn:challenge:user-id', 90, 'registration');
});

test('only /api.json loads the OpenAPI generator', async () => {
	const genOpenapiSpec = vi.fn(() => ({ openapi: '3.1.0' }));
	const loadSpec = vi.fn(() => ({ genOpenapiSpec }));
	vi.doMock('@/server/api/openapi/gen-spec.js', loadSpec);

	const { OpenApiServerService } = await import('@/server/api/openapi/OpenApiServerService.js');
	expect(loadSpec).not.toHaveBeenCalled();

	const config = mockDeep<ConstructorParameters<typeof OpenApiServerService>[0]>();
	const service = new OpenApiServerService(config);
	const app = Fastify();
	try {
		app.register(service.createServer);
		const docs = await app.inject('/api-doc');
		expect(docs.statusCode).toBe(200);
		expect(docs.body).toContain('data-url="/api.json"');
		expect(loadSpec).not.toHaveBeenCalled();

		const response = await app.inject('/api.json');
		expect(response.statusCode).toBe(200);
		expect(response.headers['cache-control']).toBe('public, max-age=600');
		expect(response.json()).toEqual({ openapi: '3.1.0' });
		expect(genOpenapiSpec).toHaveBeenCalledWith(config);
	} finally {
		await app.close();
	}
});

test('PSL loads synchronously only on the first parse', async () => {
	const require = createRequire(import.meta.url);
	const pslPath = require.resolve('psl');
	const { getPsl } = await import('@/misc/psl.js');
	expect(require.cache[pslPath]).toBeUndefined();

	const psl = getPsl();
	expect(psl.parse('www.example.co.uk')).toMatchObject({ domain: 'example.co.uk', subdomain: 'www' });
	expect(require.cache[pslPath]).toBeDefined();
	expect(getPsl()).toBe(psl);
});

test('Bull Board keeps its dashboard, API, static assets and admin authentication when enabled', async () => {
	vi.stubEnv('MK_DISABLE_BULL_BOARD', undefined);
	const { ClientServerService } = await import('@/server/web/ClientServerService.js');
	const app = Fastify();
	try {
		app.register(createClientService(ClientServerService).createServer);

		expect((await app.inject('/queue')).statusCode).toBe(401);
		expect((await app.inject({ url: '/queue', cookies: { token: 'member' } })).statusCode).toBe(403);

		const cookies = { token: 'admin' };
		const dashboard = await app.inject({ url: '/queue', cookies });
		expect(dashboard.statusCode).toBe(200);
		expect(dashboard.headers['cache-control']).toBe('private, max-age=0, must-revalidate');
		expect(dashboard.body).toContain('Bull Dashboard');
		expect(dashboard.body).toContain('/queue/');

		const asset = '/queue/static/images/logo.svg';
		expect((await app.inject(asset)).statusCode).toBe(401);
		const logo = await app.inject({ url: asset, cookies });
		expect(logo.statusCode).toBe(200);
		expect(logo.headers['content-type']).toContain('image/svg+xml');

		const api = '/queue/api/queues/system/123/logs';
		expect((await app.inject({ url: api, cookies: { token: 'member' } })).statusCode).toBe(403);
		const logs = await app.inject({ url: api, cookies });
		expect(logs.statusCode).toBe(200);
		expect(logs.json()).toEqual(['queue log']);
	} finally {
		await app.close();
	}
});

test('disabling Bull Board leaves its routes and queue adapters unregistered', async () => {
	vi.stubEnv('MK_DISABLE_BULL_BOARD', 'true');
	const loadBoard = vi.fn(() => { throw new Error('Should not import Bull Board'); });
	vi.doMock('@bull-board/api', loadBoard);
	const { ClientServerService } = await import('@/server/web/ClientServerService.js');
	const service = createClientService(ClientServerService);
	Object.defineProperty(service, 'systemQueue', {
		get() { throw new Error('Should not construct a queue adapter'); },
	});
	const app = Fastify();
	try {
		app.register(service.createServer);
		await app.ready();
		expect(loadBoard).not.toHaveBeenCalled();
		expect(app.hasRoute({ method: 'GET', url: '/queue' })).toBe(false);
		expect(app.hasRoute({ method: 'GET', url: '/queue/static/*' })).toBe(false);
	} finally {
		await app.close();
	}
});

function createClientService(ClientService: typeof ClientServerService): ClientServerService {
	const root = resolve(import.meta.dirname, '../..');
	const queue = (name: string) => ({
		name,
		metaValues: { version: 'bullmq:5' },
		getJobLogs: () => Promise.resolve({ logs: ['queue log'] }),
	});
	return Object.assign(Object.create(ClientService.prototype), {
		config: { url: 'http://localhost', frontendEmbedManifestExists: true },
		usersRepository: {
			findOneBy: ({ token }: { token: string }) => Promise.resolve({ token }),
		},
		roleService: {
			isAdministrator: ({ token }: { token: string }) => Promise.resolve(token === 'admin'),
		},
		clientLoggerService: { logger: { info: vi.fn(), error: vi.fn() } },
		frontendViteOut: root,
		staticAssets: root,
		clientAssets: root,
		assets: root,
		swAssets: root,
		systemQueue: queue('system'),
		endedPollNotificationQueue: queue('endedPollNotification'),
		postScheduledNoteQueue: queue('postScheduledNote'),
		deliverQueue: { queues: [queue('deliver')] },
		inboxQueue: { queues: [queue('inbox')] },
		relationshipQueue: { queues: [queue('relationship')] },
		dbQueue: queue('db'),
		objectStorageQueue: queue('objectStorage'),
		userWebhookDeliverQueue: queue('userWebhookDeliver'),
		systemWebhookDeliverQueue: queue('systemWebhookDeliver'),
	});
}
