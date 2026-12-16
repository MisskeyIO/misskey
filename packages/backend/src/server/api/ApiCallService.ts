/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as stream from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import { getIpHash } from '@/misc/get-ip-hash.js';
import type { MiLocalUser, MiUser } from '@/models/User.js';
import type { MiAccessToken } from '@/models/AccessToken.js';
import type Logger from '@/logger.js';
import type { UserIpsRepository } from '@/models/_.js';
import { createTemp } from '@/misc/create-temp.js';
import { AttachmentFile } from '@/server/api/endpoint-base.js';
import { bindThis } from '@/decorators.js';
import { RoleService } from '@/core/RoleService.js';
import { TelemetryService } from '@/core/telemetry/TelemetryService.js';
import type { Config } from '@/config.js';
import { MetaService } from '@/core/MetaService.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { ApiError } from './error.js';
import { RateLimiterService } from './RateLimiterService.js';
import { ApiLoggerService } from './ApiLoggerService.js';
import { AuthenticateService, AuthenticationError } from './AuthenticateService.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { IEndpoint } from './endpoints.js';
import type { OnApplicationShutdown } from '@nestjs/common';

const accessDenied = <ConstructorParameters<typeof ApiError>[0]>{
	message: 'Access denied.',
	code: 'ACCESS_DENIED',
	id: '56f35758-7dd5-468b-8439-5d6fb8ec9b8e',
	httpStatusCode: 403,
	kind: 'client',
};

const uploadFileSizeExceeded = <ConstructorParameters<typeof ApiError>[0]>{
	message: 'Maximum upload size exceeded',
	code: 'MAX_FILE_SIZE_EXCEEDED',
	id: '39591dd6-b5e8-4399-bb03-13b0a8a62a21',
	httpStatusCode: 413,
	kind: 'client',
};

const MAX_USER_IP_HISTORIES = 20_000;
const MAX_IPS_PER_USER = 32;

type ExecutableEndpoint = IEndpoint & {
	exec: (
		params: Record<string, unknown> | undefined,
		user: MiLocalUser | null | undefined,
		token: MiAccessToken | null | undefined,
		file: AttachmentFile | null,
		ip: FastifyRequest['ip'],
		headers: FastifyRequest['headers'],
	) => Promise<unknown>;
};

type PreparedFile = {
	file: AttachmentFile;
	size: number;
};

@Injectable()
export class ApiCallService implements OnApplicationShutdown {
	private logger: Logger;
	private userIpHistories: Map<MiUser['id'], Set<string>>;
	private userIpHistoriesClearIntervalId: NodeJS.Timeout | undefined;

	constructor(
		@Inject(DI.config)
		private config: Config,
		@Inject(DI.userIpsRepository)
		private userIpsRepository: UserIpsRepository,
		private metaService: MetaService,
		private authenticateService: AuthenticateService,
		private rateLimiterService: RateLimiterService,
		private roleService: RoleService,
		private apiLoggerService: ApiLoggerService,
		private telemetryService: TelemetryService,
	) {
		this.logger = this.apiLoggerService.logger;
		this.userIpHistories = new Map<MiUser['id'], Set<string>>();

		this.userIpHistoriesClearIntervalId = setInterval(() => {
			this.userIpHistories.clear();
		}, 1000 * 60 * 60).unref();
	}

	#sendApiError(reply: FastifyReply, err: ApiError): void {
		let statusCode = err.httpStatusCode;
		if (err.httpStatusCode === 401) {
			if (!reply.getHeader('WWW-Authenticate')) {
				reply.header('WWW-Authenticate', 'Bearer realm="Misskey"');
			}
		} else if (err.code === 'RATE_LIMIT_EXCEEDED') {
			const info: unknown = err.info;
			const unixEpochInSeconds = Date.now();
			if (typeof (info) === 'object' && info && 'resetMs' in info && typeof (info.resetMs) === 'number') {
				const cooldownInSeconds = Math.ceil((info.resetMs - unixEpochInSeconds) / 1000);
				// もしかするとマイナスになる可能性がなくはないのでマイナスだったら0にしておく
				reply.header('Retry-After', Math.max(cooldownInSeconds, 0).toString(10));
			} else {
				this.logger.warn(`rate limit information has unexpected type ${typeof (err.info?.reset)}`);
			}
		} else if (err.kind === 'client') {
			if (!reply.getHeader('WWW-Authenticate')) {
				reply.header('WWW-Authenticate', `Bearer realm="Misskey", error="invalid_request", error_description="${err.message}"`);
			}
			statusCode = statusCode ?? 400;
		} else if (err.kind === 'permission') {
			// (ROLE_PERMISSION_DENIEDは関係ない)
			if (err.code === 'PERMISSION_DENIED') {
				reply.header('WWW-Authenticate', `Bearer realm="Misskey", error="insufficient_scope", error_description="${err.message}"`);
			}
			statusCode = statusCode ?? 403;
		} else statusCode ??= 500;
		this.send(reply, statusCode, err);
	}

	#sendAuthenticationError(reply: FastifyReply, err: unknown): void {
		if (err instanceof AuthenticationError) {
			const message = 'Authentication failed. Please ensure your token is correct.';
			reply.header('WWW-Authenticate', `Bearer realm="Misskey", error="invalid_token", error_description="${message}"`);
			this.#sendApiError(reply, new ApiError({
				message: 'Authentication failed. Please ensure your token is correct.',
				code: 'AUTHENTICATION_FAILED',
				id: 'b0a7f5f8-dc2f-4171-b91f-de88ad238e14',
				httpStatusCode: 401,
				kind: 'client',
			}));
		} else {
			this.#sendApiError(reply, new ApiError({
				message: 'Internal error occurred. Please contact us if the error persists.',
				code: 'INTERNAL_ERROR',
				id: '5d37dbcb-891e-41ca-a3d6-e690c97775ac',
				kind: 'server',
			}));
		}
	}

	#onExecError(ep: IEndpoint, data: unknown, err: Error, userId?: MiUser['id']): void {
		if (err instanceof ApiError || err instanceof AuthenticationError) {
			throw err;
		} else if (err instanceof IdentifiableError) {
			this.logger.error(`Internal error occurred in ${ep.name}: ${err.message}`, {
				ep: ep.name,
				ps: data,
				id: err.id,
				error: {
					message: err.message,
					code: 'INTERNAL_ERROR',
					stack: err.stack,
				},
			});
			throw new ApiError(
				{
					message: err.message,
					code: 'INTERNAL_ERROR',
					id: err.id,
				},
				{
					message: err.message,
					code: err.name,
					id: err.id,
				},
			);
		} else {
			const errId = randomUUID();
			this.logger.write({
				level: 'error',
				eventName: 'api.endpoint.failed',
				message: `Internal error occurred in ${ep.name}: ${err.message}`,
				attributes: {
					'api.endpoint': ep.name,
					'error.id': errId,
					'api.params': data,
				},
				error: err,
			});

			this.telemetryService.captureMessage(`Internal error occurred in ${ep.name}: ${err.message}`, {
				level: 'error',
				userId,
				extra: {
					ep: ep.name,
					e: {
						message: err.message,
						code: err.name,
						stack: err.stack,
						id: errId,
					},
				},
			});

			throw new ApiError(
				{
					message: 'Internal error occurred. Please contact us if the error persists.',
					code: 'INTERNAL_ERROR',
					id: '5d37dbcb-891e-41ca-a3d6-e690c97775ac',
					kind: 'server',
				},
				{
					message: err.message,
					code: err.name,
					id: errId,
				},
			);
		}
	}

	@bindThis
	public handleRequest(
		endpoint: ExecutableEndpoint,
		request: FastifyRequest<{ Body: Record<string, unknown> | undefined, Querystring: Record<string, unknown> }>,
		reply: FastifyReply,
	): Promise<void> {
		const body = request.method === 'GET'
			? request.query
			: request.body;

		// https://datatracker.ietf.org/doc/html/rfc6750.html#section-2.1 (case sensitive)
		const token = request.headers.authorization?.startsWith('Bearer ')
			? request.headers.authorization.slice(7)
			: body?.['i'];
		if (token != null && typeof token !== 'string') {
			reply.code(400);
			return Promise.resolve();
		}

		return this.telemetryService.startSpan('API: ' + endpoint.name, () => this.authenticateService.authenticate(token).then(([user, app]) => {
			const call = this.call(endpoint, user, app, body, null, request).then((res) => {
				if (request.method === 'GET' && endpoint.meta.cacheSec && !token && !user) {
					reply.header('Cache-Control', `public, max-age=${endpoint.meta.cacheSec}`);
				}
				this.send(reply, res);
			}).catch((err: ApiError) => {
				this.#sendApiError(reply, err);
			});

			if (user) {
				this.logIp(request, user);
			}

			return call;
		}).catch(err => {
			this.#sendAuthenticationError(reply, err);
		}));
	}

	@bindThis
	public async handleMultipartRequest(
		endpoint: ExecutableEndpoint,
		request: FastifyRequest<{ Body: Record<string, unknown>, Querystring: Record<string, unknown> }>,
		reply: FastifyReply,
	): Promise<void> {
		const multipartData = await request.file().catch(() => {
			/* multipart でない場合は下で 400 を返します。 */
		});
		if (multipartData == null) {
			reply.code(400);
			reply.send();
			return;
		}
		const [path, cleanup] = await createTemp();

		try {
			await stream.pipeline(multipartData.file, fs.createWriteStream(path));

			// truncated はストリームを読み切った後に確認します。
			if (multipartData.file.truncated) {
				reply.code(413);
				reply.send();
				return;
			}

			const fields = {} as Record<string, unknown>;
			for (const [k, v] of Object.entries(multipartData.fields)) {
				fields[k] = typeof v === 'object' && 'value' in v ? v.value : undefined;
			}

			// https://datatracker.ietf.org/doc/html/rfc6750.html#section-2.1 (case sensitive)
			const token = request.headers.authorization?.startsWith('Bearer ')
				? request.headers.authorization.slice(7)
				: fields['i'];
			if (token != null && typeof token !== 'string') {
				reply.code(400);
				return;
			}

			const stats = await fs.promises.stat(path);
			// Busboy can emit a file part without a filename.
			const filename = multipartData.filename as string | undefined;
			const preparedFile: PreparedFile = {
				file: {
					name: filename ?? null,
					path,
				},
				size: stats.size,
			};

			return await this.telemetryService.startSpan('API: ' + endpoint.name, () => this.authenticateService.authenticate(token).then(([user, app]) => {
				const call = this.call(endpoint, user, app, fields, preparedFile, request).then((res) => {
					this.send(reply, res);
				}).catch((err: ApiError) => {
					this.#sendApiError(reply, err);
				});

				if (user) {
					this.logIp(request, user);
				}

				return call;
			}).catch(err => {
				this.#sendAuthenticationError(reply, err);
			}));
		} finally {
			cleanup();
		}
	}

	@bindThis
	private send(reply: FastifyReply, x?: unknown, y?: ApiError) {
		if (x == null) {
			reply.code(204);
			reply.send();
		} else if (typeof x === 'number' && y) {
			reply.code(x);
			reply.send({
				error: {
					message: y.message,
					code: y.code,
					id: y.id,
					kind: y.kind,
					...(y.info ? { info: y.info } : {}),
				},
			});
		} else {
			// 文字列を返す場合は、JSON.stringify通さないとJSONと認識されない
			reply.send(typeof x === 'string' ? JSON.stringify(x) : x);
		}
	}

	@bindThis
	private async logIp(request: FastifyRequest, user: MiLocalUser) {
		const meta = await this.metaService.fetch();
		if (!meta.enableIpLogging || this.userIpHistoriesClearIntervalId == null) return;
		const ip = request.ip;
		let ips = this.userIpHistories.get(user.id);
		if (ips?.has(ip)) return;

		if (ips == null) {
			if (this.userIpHistories.size >= MAX_USER_IP_HISTORIES) {
				const oldest = this.userIpHistories.keys().next();
				if (!oldest.done) this.userIpHistories.delete(oldest.value);
			}
			ips = new Set();
			this.userIpHistories.set(user.id, ips);
		} else if (ips.size >= MAX_IPS_PER_USER) {
			const oldest = ips.values().next();
			if (!oldest.done) ips.delete(oldest.value);
		}
		ips.add(ip);

		try {
			this.userIpsRepository.createQueryBuilder().insert().values({
				createdAt: new Date(),
				userId: user.id,
				ip: ip,
			}).orIgnore(true).execute();
		} catch {
			// IP logging is best effort.
		}
	}

	@bindThis
	private async call(
		ep: ExecutableEndpoint,
		user: MiLocalUser | null | undefined,
		token: MiAccessToken | null | undefined,
		data: Record<string, unknown> | undefined,
		preparedFile: PreparedFile | null | undefined,
		request: FastifyRequest<{ Body: Record<string, unknown> | undefined, Querystring: Record<string, unknown> }>,
	) {
		const meta = await this.metaService.fetch();
		const isSecure = user != null && token == null;

		if (ep.meta.secure && !isSecure) {
			throw new ApiError(accessDenied);
		}
		const bypassRateLimit = this.config.bypassRateLimit?.some(({
			header,
			value,
		}) => request.headers[header] === value) ?? false;
		if (ep.meta.limit && !bypassRateLimit && (!ep.meta.limit.anonymousOnly || user == null)) {
			let limitActor: string | null = null;
			if (user) {
				limitActor = user.id;
			} else if (this.config.enableIpRateLimit) {
				if (process.env.NODE_ENV === 'production' && (request.ip === '::1' || request.ip === '127.0.0.1')) {
					this.logger.warn('Recieved API request from localhost IP address for rate limiting in production environment. This is likely due to an improper trustProxy setting in the config file.');
				}

				limitActor = getIpHash(request.ip);
			}

			const limit = { ...ep.meta.limit, key: ep.meta.limit.key ?? ep.name };

			// TODO: 毎リクエスト計算するのもあれだしキャッシュしたい
			const factor = user ? (await this.roleService.getUserPolicies(user.id)).rateLimitFactor : 1;

			if (limitActor != null && factor > 0) {
				// Rate limit
				const rateLimit = await this.rateLimiterService.limit(limit, limitActor, factor);
				if (rateLimit != null) {
					throw new ApiError({
						message: 'Rate limit exceeded. Please try again later.',
						code: 'RATE_LIMIT_EXCEEDED',
						id: 'd5826d14-3982-4d2e-8011-b9e9f02499ef',
						httpStatusCode: 429,
					}, rateLimit.info);
				}
			}
		}

		if (ep.meta.requireCredential || ep.meta.requireModerator || ep.meta.requireAdmin) {
			if (user == null) {
				throw new ApiError({
					message: 'Credential required.',
					code: 'CREDENTIAL_REQUIRED',
					id: '1384574d-a912-4b81-8601-c7b1c4085df1',
					httpStatusCode: 401,
				});
			} else if (user.isSuspended) {
				throw new ApiError({
					message: 'Your account has been suspended.',
					code: 'YOUR_ACCOUNT_SUSPENDED',
					kind: 'permission',
					id: 'a8c724b3-6e9c-4b46-b1a8-bc3ed6258370',
				});
			}
		}

		if (ep.meta.prohibitMoved) {
			if (user?.movedToUri) {
				throw new ApiError({
					message: 'You have moved your account.',
					code: 'YOUR_ACCOUNT_MOVED',
					kind: 'permission',
					id: '56f20ec9-fd06-4fa5-841b-edd6d7d4fa31',
				});
			}
		}

		if (user && (ep.meta.requireModerator || ep.meta.requireAdmin) && meta.rootUserId !== user.id) {
			const myRoles = await this.roleService.getUserRoles(user.id);
			if (ep.meta.requireModerator && !myRoles.some(r => r.isModerator || r.isAdministrator)) {
				throw new ApiError({
					message: 'You are not assigned to a moderator role.',
					code: 'ROLE_PERMISSION_DENIED',
					kind: 'permission',
					id: 'd33d5333-db36-423d-a8f9-1a2b9549da41',
				});
			}
			if (ep.meta.requireAdmin && !myRoles.some(r => r.isAdministrator)) {
				throw new ApiError({
					message: 'You are not assigned to an administrator role.',
					code: 'ROLE_PERMISSION_DENIED',
					kind: 'permission',
					id: 'c3d38592-54c0-429d-be96-5636b0431a61',
				});
			}
		}

		const isRoot = meta.rootUserId != null && user?.id === meta.rootUserId;
		if (ep.meta.requiredRolePolicy != null && !isRoot) {
			const myRoles = user == null ? [] : await this.roleService.getUserRoles(user.id);
			const policies = await this.roleService.getUserPolicies(user?.id ?? null);
			if (!policies[ep.meta.requiredRolePolicy] && !myRoles.some(r => r.isAdministrator)) {
				throw new ApiError({
					message: 'You are not assigned to a required role.',
					code: 'ROLE_PERMISSION_DENIED',
					id: '7f86f06f-7e15-4057-8561-f4b6d4ac755a',
				});
			}
		}

		if (token && ((ep.meta.kind && !token.permission.some(p => p === ep.meta.kind))
			|| (!ep.meta.kind && (ep.meta.requireCredential || ep.meta.requireModerator || ep.meta.requireAdmin)))) {
			throw new ApiError({
				message: 'Your app does not have the necessary permissions to use this endpoint.',
				code: 'PERMISSION_DENIED',
				kind: 'permission',
				id: '1370e5b7-d4eb-4566-bb1d-7748ee6a1838',
			});
		}

		// Cast non JSON input
		if ((ep.meta.requireFile || request.method === 'GET') && ep.params.properties && data != null) {
			const properties = ep.params.properties;
			for (const k of Object.keys(properties)) {
				const param = properties[k];
				if (['boolean', 'number', 'integer'].includes(param.type ?? '') && typeof data[k] === 'string') {
					try {
						data[k] = JSON.parse(data[k]);
					} catch {
						throw new ApiError({
							message: 'Invalid param.',
							code: 'INVALID_PARAM',
							id: '0b5f1631-7c1a-41a6-b399-cce335f34d85',
						}, {
							param: k,
							reason: `cannot cast to ${param.type}`,
						});
					}
				}
			}
		}

		let attachmentFile: AttachmentFile | null = null;
		if (ep.meta.requireFile && preparedFile) {
			if (user == null) throw new TypeError('File upload requires an authenticated user');
			const policies = await this.roleService.getUserPolicies(user.id);
			const userMaxFileSize = policies.maxFileSizeMb * 1024 * 1024;

			if (preparedFile.size > userMaxFileSize) {
				throw new ApiError(uploadFileSizeExceeded);
			}

			attachmentFile = preparedFile.file;
		}

		// API span は認証・制限・引数検証も含むよう、呼び出し元で開始します。
		return await ep.exec(data, user, token, attachmentFile, request.ip, request.headers)
			.catch((err: Error) => this.#onExecError(ep, data, err, user?.id));
	}

	@bindThis
	public dispose(): void {
		clearInterval(this.userIpHistoriesClearIntervalId);
		this.userIpHistoriesClearIntervalId = undefined;
		this.userIpHistories.clear();
	}

	@bindThis
	public onApplicationShutdown(_signal?: string): void {
		this.dispose();
	}
}
