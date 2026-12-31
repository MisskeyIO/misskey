/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import Fastify from 'fastify';
import * as jose from 'jose';
import { MiUser } from '@/models/User.js';
import { MiUserProfile } from '@/models/UserProfile.js';
import { MiSingleSignOnServiceProvider } from '@/models/SingleSignOnServiceProvider.js';
import { JWTIdentifyProviderService } from '@/server/sso/JWTIdentifyProviderService.js';
import { publicRecapWindow, recapAssertion } from '@/misc/recap-2026.js';

const member = { id: 'user-1', host: null, isDeleted: false, isSuspended: false, isBot: false, movedToUri: null };
const settings = {
	MK_RECAP_ENABLED: '1',
	MK_RECAP_AUDIENCE: 'all',
	MK_RECAP_APP_ORIGIN: 'https://app.example',
	MK_RECAP_WORKER_ORIGIN: 'https://worker.example',
	MK_RECAP_OPEN_AT: '2026-12-31T00:00:00+09:00',
	MK_RECAP_CLOSE_AT: '2027-03-01T00:00:00+09:00',
	MK_RECAP_LOCAL_KEY: 'l'.repeat(43),
	MK_RECAP_SERVICE_ID: 'service-1',
};
const start = Date.parse(settings.MK_RECAP_OPEN_AT);
const end = Date.parse(settings.MK_RECAP_CLOSE_AT);
const pass = (me: Parameters<typeof recapAssertion>[0], now = start, config = {}) =>
	recapAssertion(me, settings.MK_RECAP_APP_ORIGIN, { ...settings, ...config }, now, 'n'.repeat(43));

describe('year in review navigation', () => {
	test('only publishes the actual opening and closing times', () => {
		const origin = settings.MK_RECAP_APP_ORIGIN;
		const window = { ...settings, MK_RECAP_OPEN_AT: '2027-01-01T00:00:00+09:00', MK_RECAP_CLOSE_AT: '2027-02-01T00:00:00+09:00' };
		expect(publicRecapWindow(origin, window)).toStrictEqual({
			opensAt: Date.parse(window.MK_RECAP_OPEN_AT),
			closesAt: Date.parse(window.MK_RECAP_CLOSE_AT),
		});
		expect(publicRecapWindow(origin, { ...window, MK_RECAP_CLOSE_AT: window.MK_RECAP_OPEN_AT })).toBeNull();
		expect(publicRecapWindow('https://example.test', window)).toBeNull();
		for (const setting of Object.keys(settings)) {
			expect(publicRecapWindow(origin, { ...settings, [setting]: undefined })).toBeNull();
		}
	});

	test('hides disabled and preview campaigns without blocking a tester’s direct link', () => {
		const preview = { ...settings, MK_RECAP_AUDIENCE: 'preview', MK_RECAP_TESTERS: member.id };
		expect(publicRecapWindow(settings.MK_RECAP_APP_ORIGIN, { ...settings, MK_RECAP_ENABLED: '0' })).toBeNull();
		expect(publicRecapWindow(settings.MK_RECAP_APP_ORIGIN, preview)).toBeNull();
		expect(pass(member, start, preview)).not.toBeNull();
	});
});

describe('year in review SSO assertion', () => {
	test('does not expose the local account and gives every session a different reference', () => {
		const a = pass(member);
		const b = pass(member);
		const c = pass({ ...member, id: 'user-2' });
		expect(a?.subject).toBe(b?.subject);
		expect(a?.subject).not.toBe(c?.subject);
		expect(a?.payload.ref).not.toBe(b?.payload.ref);
		expect(a?.payload.ref).not.toContain(member.id);
		expect(Object.keys(a?.payload ?? {}).sort()).toEqual(['nonce', 'ref']);
		expect(recapAssertion(member, settings.MK_RECAP_APP_ORIGIN, settings, start, 'bad')).toBeNull();
		expect(a?.expires).toBe(start / 1000 + 120);
	});
	test('bounds the campaign and clips the last pass at closing time', () => {
		expect(pass(member, start - 1)).toBeNull();
		expect(pass(member, end - 1)?.expires).toBe(end / 1000);
		expect(pass(member, end)).toBeNull();
		expect(pass(member, start, { MK_RECAP_CLOSE_AT: '2027-03-01T00:00:01+09:00' })).toBeNull();
		expect(pass(member, start, { MK_RECAP_OPEN_AT: '2026-12-30T00:00:00+09:00' })).toBeNull();
	});
	test('fails closed on an incomplete or mismatched rollout', () => {
		for (const setting of Object.keys(settings)) {
			expect(pass(member, start, { [setting]: undefined })).toBeNull();
		}
		for (const value of [settings.MK_RECAP_APP_ORIGIN, 'http://worker.example', 'https://worker.example/page', 'https://user@worker.example', 'invalid']) {
			expect(pass(member, start, { MK_RECAP_WORKER_ORIGIN: value })).toBeNull();
		}
		expect(pass(member, start, { MK_RECAP_LOCAL_KEY: 'short' })).toBeNull();
		expect(pass(member, start, { MK_RECAP_AUDIENCE: 'preview', MK_RECAP_TESTERS: 'user-10' })).toBeNull();
	});
	test('excludes deleted, suspended, moved and automated accounts', () => {
		for (const patch of [{ isDeleted: true }, { isBot: true }, { isSuspended: true }, { movedToUri: 'urn:sample' }, { id: '' }]) {
			expect(pass({ ...member, ...patch })).toBeNull();
		}
	});
});

test('the JWT SSO provider signs only a single-use, pseudonymous, short-lived assertion', async () => {
	const app = Fastify();
	const pair = await jose.generateKeyPair('RS256', { extractable: true });
	const provider = Object.assign(new MiSingleSignOnServiceProvider(), {
		id: settings.MK_RECAP_SERVICE_ID,
		issuer: settings.MK_RECAP_APP_ORIGIN,
		audience: ['urn:misskey.io:recap:2026'],
		acsUrl: settings.MK_RECAP_WORKER_ORIGIN + '/auth/callback',
		binding: 'post' as const,
		signatureAlgorithm: 'RS256',
		privateKey: JSON.stringify(await jose.exportJWK(pair.privateKey)),
	});
	type Dependencies = ConstructorParameters<typeof JWTIdentifyProviderService>;
	const redis = mockDeep<Dependencies[1]>();
	const providers = mockDeep<Dependencies[2]>();
	const profiles = mockDeep<Dependencies[4]>();
	const roles = mockDeep<Dependencies[5]>();
	const cache = mockDeep<Dependencies[6]>();
	const log = mockDeep<Dependencies[7]>();
	const html = mockDeep<Dependencies[8]>();
	html.getCommonData.mockResolvedValue({
		version: 'test', config: mockDeep<Dependencies[0]>({ url: settings.MK_RECAP_APP_ORIGIN }),
		langs: [], instanceName: 'Test', instanceUrl: settings.MK_RECAP_APP_ORIGIN,
		icon: null, appleTouchIcon: null, themeColor: null, now: start, federationEnabled: true,
		serverErrorImageUrl: '', infoImageUrl: '', notFoundImageUrl: '',
		frontendViteFiles: null, frontendBootloaderJs: null, frontendBootloaderCss: null,
		frontendEmbedViteFiles: null, frontendEmbedBootloaderJs: null, frontendEmbedBootloaderCss: null,
	});
	log.getLogger.mockReturnValue(mockDeep());
	const nonce = 'n'.repeat(43);
	redis.get.mockResolvedValue(JSON.stringify({ serviceId: provider.id, returnTo: nonce }));
	redis.del.mockResolvedValueOnce(1).mockResolvedValue(0);
	providers.findOneBy.mockResolvedValue(provider);
	cache.localUserByNativeTokenCache.fetch.mockResolvedValue(Object.assign(new MiUser({ ...member, username: 'sample', createdAt: new Date(start) }), { host: null, uri: null }));
	const service = new JWTIdentifyProviderService(
		mockDeep<Dependencies[0]>({ url: settings.MK_RECAP_APP_ORIGIN }),
		redis, providers, mockDeep(), profiles, roles, cache, log, html,
	);
	app.register(service.createServer, { prefix: '/sso/jwt' });
	const authorize = () => app.inject({
		url: '/sso/jwt/authorize',
		method: 'POST',
		payload: { transaction_id: 'transaction-1', login_token: 'session-1' },
	});
	try {
		await app.ready();
		for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
		vi.useFakeTimers({ toFake: ['Date'], now: start + 1000 });
		for (const params of ['prompt=none&return_to=' + nonce, 'prompt=consent&return_to=bad']) {
			expect((await app.inject({ url: '/sso/jwt/' + provider.id + '?' + params })).statusCode).toBe(403);
		}
		expect(redis.set).not.toHaveBeenCalled();
		const consent = await app.inject({ url: '/sso/jwt/' + provider.id + '?prompt=consent&return_to=' + nonce });
		expect(consent.statusCode).toBe(200);
		expect(consent.body).toContain('<meta name="referrer" content="strict-origin"');
		expect(consent.body).not.toContain(nonce);
		const response = await authorize();
		expect(response.statusCode).toBe(200);
		const result = response.json();
		expect(result.binding).toBe('post');
		expect(result.action).toBe(provider.acsUrl);
		expect(result.context.return_to).toBe(nonce);
		const verified = await jose.jwtVerify(result.context.jwt, pair.publicKey, {
			issuer: provider.issuer, audience: provider.audience, algorithms: ['RS256'],
		});
		expect(Object.keys(verified.payload).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'jti', 'nonce', 'ref', 'sub']);
		expect(verified.payload.sub).toBe(pass(member)?.subject);
		expect(verified.payload.nonce).toBe(nonce);
		expect(verified.payload.exp).toBe(start / 1000 + 121);
		expect((await authorize()).statusCode).toBe(403);
		vi.stubEnv('MK_RECAP_ENABLED', '0');
		expect((await authorize()).statusCode).toBe(403);
		vi.stubEnv('MK_RECAP_ENABLED', '1');
		provider.acsUrl = 'https://other.example/auth/callback';
		expect((await authorize()).statusCode).toBe(403);
		expect(profiles.findOneByOrFail).not.toHaveBeenCalled();

		// Existing JWT login integrations still receive their original profile.
		provider.id = 'service-2';
		provider.audience = ['another-service'];
		redis.get.mockResolvedValue(JSON.stringify({ serviceId: provider.id, returnTo: 'return-path' }));
		profiles.findOneByOrFail.mockResolvedValue(new MiUserProfile({ emailVerified: false }));
		roles.isAdministrator.mockResolvedValue(false);
		roles.isModerator.mockResolvedValue(false);
		roles.getUserRoles.mockResolvedValue([]);
		const otherConsent = await app.inject({ url: '/sso/jwt/' + provider.id });
		expect(otherConsent.statusCode).toBe(200);
		expect(otherConsent.body).not.toContain('<meta name="referrer" content="strict-origin"');
		const other = await authorize();
		expect(other.statusCode).toBe(200);
		const original = await jose.jwtVerify(other.json().context.jwt, pair.publicKey, { audience: 'another-service' });
		expect(original.payload.sub).toBe(member.id);
		expect(original.payload.preferred_username).toBe('sample');
		expect(original.payload).not.toHaveProperty('ref');
	} finally {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		await app.close();
	}
});
