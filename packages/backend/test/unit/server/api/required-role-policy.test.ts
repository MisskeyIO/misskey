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
	{ label: 'anonymous, denied', userId: null, policy: false, status: 400, errorCode: 'ROLE_PERMISSION_DENIED' },
	{ label: 'anonymous, credentials required', userId: null, policy: true, requireCredential: true, status: 401, errorCode: 'CREDENTIAL_REQUIRED' },
	{ label: 'signed in, allowed', userId: 'user-1', policy: true, status: 200 },
	{ label: 'signed in, denied', userId: 'user-1', policy: false, status: 400, errorCode: 'ROLE_PERMISSION_DENIED' },
	{ label: 'administrator, denied policy', userId: 'user-1', policy: false, isAdministrator: true, status: 200 },
	{ label: 'root, denied policy', userId: 'root-user', policy: false, status: 200 },
])('enforces the required role policy ($label)', async ({ userId, policy, requireCredential, isAdministrator, status, errorCode }) => {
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
	const service = new ApiCallService(
		mock<Config>({ bypassRateLimit: [], enableIpRateLimit: false }),
		mock<UserIpsRepository>(),
		metaService,
		authenticateService,
		mock<RateLimiterService>(),
		roleService,
		mock<ApiLoggerService>({ logger: mock<Logger>() }),
		telemetryService,
	);
	const users = [{ id: 'user-2' }];
	const exec = vi.fn().mockResolvedValue(users);
	const endpoint = {
		name: 'users/search',
		meta: requireCredential ? { ...meta, requireCredential: true, kind: 'read:account' } as const : meta,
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
		if (requireCredential || userId === 'root-user') {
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
