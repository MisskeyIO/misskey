/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { sign } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import * as jose from 'jose';
import * as saml from 'samlify';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { LoggerService } from '@/core/LoggerService.js';
import { genX509CertFromJWK } from '@/misc/gen-x509-cert-from-jwk.js';
import type { MiSingleSignOnServiceProvider } from '@/models/_.js';
import { SAMLIdentifyProviderService } from '@/server/sso/SAMLIdentifyProviderService.js';
import type { CommonData } from '@/server/web/views/_.js';

describe('SAMLIdentifyProviderService', () => {
	type Dependencies = ConstructorParameters<typeof SAMLIdentifyProviderService>;

	const issuer = 'https://sp.example/metadata';
	const serviceId = 'test-provider';
	const route = `/sso/saml/${serviceId}`;
	const relayStateUrl = 'https://sp.example/cb?foo=1&bar=baz%20qux';
	const set = vi.fn<(key: string, value: string, expiryMode: 'EX', seconds: number) => Promise<string>>();
	const findOneBy = vi.fn<() => Promise<MiSingleSignOnServiceProvider>>();
	let fastify: FastifyInstance;
	let service: SAMLIdentifyProviderService;
	let provider: MiSingleSignOnServiceProvider;
	let signingKey: string;

	beforeAll(async () => {
		const config = loadConfig();
		const { publicKey, privateKey } = await jose.generateKeyPair('RS256', { extractable: true });
		const privateJwk = JSON.stringify(await jose.exportJWK(privateKey));
		signingKey = await jose.exportPKCS8(privateKey);
		const createdAt = new Date('2026-01-01T00:00:00Z');

		provider = {
			id: serviceId,
			createdAt,
			name: 'Test SAML SP',
			type: 'saml',
			issuer,
			audience: [],
			binding: 'post',
			acsUrl: 'https://sp.example/acs',
			publicKey: await genX509CertFromJWK(
				'sp.example',
				createdAt,
				new Date('2099-01-01T00:00:00Z'),
				JSON.stringify(await jose.exportJWK(publicKey)),
				privateJwk,
				'RS256',
			),
			privateKey: privateJwk,
			signatureAlgorithm: 'RS256',
			cipherAlgorithm: null,
			wantAuthnRequestsSigned: false,
			wantAssertionsSigned: true,
			wantEmailAddressNormalized: true,
		};

		const commonData: CommonData = {
			version: config.version,
			config,
			langs: [],
			instanceName: 'Misskey',
			icon: null,
			appleTouchIcon: null,
			themeColor: null,
			serverErrorImageUrl: '',
			infoImageUrl: '',
			notFoundImageUrl: '',
			instanceUrl: config.url,
			now: 0,
			federationEnabled: true,
			frontendViteFiles: null,
			frontendBootloaderJs: null,
			frontendBootloaderCss: null,
			frontendEmbedViteFiles: null,
			frontendEmbedBootloaderJs: null,
			frontendEmbedBootloaderCss: null,
		};
		service = new SAMLIdentifyProviderService(
			config,
			{ set } as unknown as Dependencies[1],
			{ findOneBy } as unknown as Dependencies[2],
			{} as Dependencies[3],
			{} as Dependencies[4],
			{} as Dependencies[5],
			{} as Dependencies[6],
			new LoggerService(),
			{ getCommonData: async () => commonData } as Dependencies[8],
		);

		fastify = Fastify();
		await fastify.register(service.createServer, { prefix: '/sso/saml' });
	});

	beforeEach(() => {
		set.mockClear().mockResolvedValue('OK');
	});

	afterAll(async () => {
		await fastify?.close();
	});

	async function createLoginRequest(binding: 'redirect' | 'post', signed: boolean, relayState?: string) {
		const spConfig = { ...provider, wantAuthnRequestsSigned: signed };
		findOneBy.mockResolvedValue(spConfig);
		const idp = saml.IdentityProvider({ metadata: await service.createIdPMetadataXml(spConfig) });
		const sp = saml.ServiceProvider({
			metadata: await service.createSPMetadataXml(spConfig),
			privateKey: signingKey,
			relayState,
		});

		return sp.createLoginRequest(idp, binding);
	}

	function expectTransaction(requestId: string, relayState?: string) {
		expect(set).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^sso:saml:transaction:/), expect.any(String), 'EX', 300);
		const transaction = JSON.parse(set.mock.calls[0][1]);
		expect(transaction.relayState).toBe(relayState);
		expect(transaction).toMatchObject({
			serviceId,
			flowResult: { extract: { issuer, request: { id: requestId } } },
		});
	}

	test('accepts a signed HTTP-Redirect AuthnRequest without RelayState', async () => {
		const { id, context } = await createLoginRequest('redirect', true);
		const response = await fastify.inject({ url: context });

		expect(response.statusCode, response.body).toBe(200);
		expectTransaction(id);
	});

	test('preserves signed RelayState encoding and accepts unrelated query parameters', async () => {
		const { id, context } = await createLoginRequest('redirect', true, relayStateUrl);
		const response = await fastify.inject({ url: context.replace('?', '?prompt=none&') });

		expect(response.statusCode, response.body).toBe(200);
		expect(response.body).toContain('name="misskey:sso:prompt" content="none"');
		expectTransaction(id, relayStateUrl);
	});

	test('verifies lowercase percent escapes in SAML signature order', async () => {
		const { id, context } = await createLoginRequest('redirect', true, relayStateUrl);
		const [samlRequest, relayState, sigAlg] = new URL(context).search.slice(1).split('&');
		const lowercaseRelayState = relayState.replace(/%[0-9A-F]{2}/g, escape => escape.toLowerCase());
		const octetString = [samlRequest, lowercaseRelayState, sigAlg].join('&');
		const signature = sign('sha256', Buffer.from(octetString), signingKey).toString('base64');
		const response = await fastify.inject({
			url: `${route}?${sigAlg}&${lowercaseRelayState}&${samlRequest}&Signature=${encodeURIComponent(signature)}`,
		});

		expect(response.statusCode, response.body).toBe(200);
		expectTransaction(id, relayStateUrl);
	});

	test.each([
		['Signature', (url: string) => url.replace(/&Signature=([A-Za-z0-9])/, (_, first: string) => `&Signature=${first === 'A' ? 'B' : 'A'}`)],
		['RelayState', (url: string) => url.replace('&RelayState=' + encodeURIComponent(relayStateUrl), '&RelayState=modified')],
	] as const)('rejects a signed HTTP-Redirect AuthnRequest with a modified %s', async (_field, modify) => {
		const { context } = await createLoginRequest('redirect', true, relayStateUrl);
		const url = modify(context);
		expect(url).not.toBe(context);

		const response = await fastify.inject({ url });

		expect(response.statusCode).toBe(400);
		expect(response.json()).toMatchObject({ error: { code: 'INVALID_SAML_REQUEST' } });
		expect(set).not.toHaveBeenCalled();
	});

	test('accepts an unsigned HTTP-Redirect AuthnRequest when signing is optional', async () => {
		const { id, context } = await createLoginRequest('redirect', false);
		const response = await fastify.inject({ url: context });

		expect(response.statusCode, response.body).toBe(200);
		expectTransaction(id);
	});

	test('rejects a request with no query string or SAMLRequest body', async () => {
		findOneBy.mockResolvedValue(provider);
		const response = await fastify.inject({ url: route });

		expect(response.statusCode).toBe(400);
		expect(response.json()).toMatchObject({ error: { code: 'NO_SAML_REQUEST' } });
		expect(set).not.toHaveBeenCalled();
	});

	test.each([true, false])('accepts HTTP-POST with wantAuthnRequestsSigned=%s', async (signed) => {
		const { id, context } = await createLoginRequest('post', signed, relayStateUrl);
		const response = await fastify.inject({
			method: 'POST',
			url: route,
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			payload: new URLSearchParams({ SAMLRequest: context, RelayState: relayStateUrl }).toString(),
		});

		expect(response.statusCode, response.body).toBe(200);
		expectTransaction(id, relayStateUrl);
	});
});
