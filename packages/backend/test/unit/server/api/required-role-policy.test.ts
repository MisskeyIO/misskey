/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test, vi } from 'vitest';
import Fastify from 'fastify';
import { mock } from 'vitest-mock-extended';
import type { Config } from '@/config.js';
import type { MetaService } from '@/core/MetaService.js';
import type { RoleService } from '@/core/RoleService.js';
import type { TelemetryService } from '@/core/telemetry/TelemetryService.js';
import type Logger from '@/logger.js';
import type { UserIpsRepository } from '@/models/_.js';
import type { MiMeta } from '@/models/Meta.js';
import type { MiRole } from '@/models/Role.js';
import type { MiLocalUser } from '@/models/User.js';
import type { ApiLoggerService } from '@/server/api/ApiLoggerService.js';
import type { AuthenticateService } from '@/server/api/AuthenticateService.js';
import type { RateLimiterService } from '@/server/api/RateLimiterService.js';
import { DEFAULT_POLICIES } from '@/core/RoleService.js';
import { ApiCallService } from '@/server/api/ApiCallService.js';
import { meta, paramDef } from '@/server/api/endpoints/users/search.js';

test.each([
	{ label: 'anonymous, allowed', userId: null, policy: true, status: 200 },
	{ label: 'anonymous, IP quota available', userId: null, policy: true, ipLimit: true, status: 200 },
	{ label: 'anonymous, IP quota exhausted', userId: null, policy: true, ipLimit: true, status: 429, errorCode: 'RATE_LIMIT_EXCEEDED' },
	{ label: 'signed in, not subject to the guest quota', userId: 'user-1', policy: true, ipLimit: true, status: 200 },
	{ label: 'signed in, ordinary endpoint quota exhausted', userId: 'user-1', policy: true, standardLimit: true, status: 429, errorCode: 'RATE_LIMIT_EXCEEDED' },
	{ label: 'anonymous, denied', userId: null, policy: false, status: 400, errorCode: 'ROLE_PERMISSION_DENIED' },
	{ label: 'anonymous, credentials required', userId: null, policy: true, requireCredential: true, status: 401, errorCode: 'CREDENTIAL_REQUIRED' },
	{ label: 'signed in, allowed', userId: 'user-1', policy: true, status: 200 },
	{ label: 'signed in, denied', userId: 'user-1', policy: false, status: 400, errorCode: 'ROLE_PERMISSION_DENIED' },
	{ label: 'administrator, denied policy', userId: 'user-1', policy: false, isAdministrator: true, status: 200 },
	{ label: 'root, denied policy', userId: 'root-user', policy: false, status: 200 },
])('enforces the required role policy ($label)', async ({ userId, policy, requireCredential, isAdministrator, ipLimit = false, standardLimit = false, status, errorCode }) => {
	const app = Fastify();
	const user = userId == null ? null : mock<MiLocalUser>({ id: userId, host: null });
	const metaService = mock<MetaService>();
	metaService.fetch.mockResolvedValue(mock<MiMeta>({ rootUserId: user == null ? null : 'root-user', enableIpLogging: false }));
	const authenticateService = mock<AuthenticateService>();
	authenticateService.authenticate.mockResolvedValue([user, null]);
	const roleService = mock<RoleService>();
	roleService.getUserPolicies.mockResolvedValue({ ...DEFAULT_POLICIES, canSearchUsers: policy });
	roleService.getUserRoles.mockResolvedValue([mock<MiRole>({ isAdministrator: isAdministrator ?? false })]);
	const telemetryService = mock<TelemetryService>({ startSpan: (_name, callback) => callback() });
	const rateLimiter = mock<RateLimiterService>();
	rateLimiter.limit.mockResolvedValue(status === 429 ? {
		code: 'RATE_LIMIT_EXCEEDED',
		info: { total: 60, remaining: 0, reset: 60, resetMs: 60_000 },
	} : null);
	const service = new ApiCallService(
		mock<Config>({ bypassRateLimit: [], enableIpRateLimit: ipLimit }),
		mock<UserIpsRepository>(),
		metaService,
		authenticateService,
		rateLimiter,
		roleService,
		mock<ApiLoggerService>({ logger: mock<Logger>() }),
		telemetryService,
	);
	const users = [{ id: 'user-2' }];
	const exec = vi.fn().mockResolvedValue(users);
	const searchMeta = standardLimit ? { ...meta, limit: { duration: 60_000, max: 60 } } : meta;
	const endpoint = {
		name: 'users/search',
		meta: requireCredential ? { ...searchMeta, requireCredential: true, kind: 'read:account' } as const : searchMeta,
		params: paramDef,
		exec,
	};
	app.post<{ Body: Record<string, unknown>, Querystring: Record<string, unknown> }>('/api/users/search', async (request, reply) => {
		await service.handleRequest(endpoint, request, reply);
	});

	try {
		const response = await app.inject({ method: 'POST', url: '/api/users/search', payload: { query: 'user-2' } });
		expect(response.statusCode, response.body).toBe(status);
		if (errorCode) {
			expect(response.json()).toMatchObject({ error: { code: errorCode } });
			expect(exec).not.toHaveBeenCalled();
		} else {
			expect(response.json()).toEqual(users);
		}
		if (standardLimit) {
			expect(rateLimiter.limit).toHaveBeenCalledExactlyOnceWith(
				{ key: 'users/search', max: 60, duration: 60_000 }, userId, 1,
			);
		} else if (ipLimit && !user) {
			expect(rateLimiter.limit).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ key: 'users/search', max: 60, duration: 60_000 }),
				expect.stringMatching(/^ip-/), 1,
			);
		} else {
			expect(rateLimiter.limit).not.toHaveBeenCalled();
		}
		if (requireCredential || userId === 'root-user' || (status === 429 && !user)) {
			expect(roleService.getUserPolicies).not.toHaveBeenCalled();
		} else {
			expect(roleService.getUserPolicies).toHaveBeenCalledWith(userId);
		}
		if (user == null || userId === 'root-user') {
			expect(roleService.getUserRoles).not.toHaveBeenCalled();
		}
	} finally {
		service.dispose();
		await app.close();
	}
});
