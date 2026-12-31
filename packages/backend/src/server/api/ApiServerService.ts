/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { ModuleRef } from '@nestjs/core';
import fastifyCookie from '@fastify/cookie';
import type { Config } from '@/config.js';
import type { InstancesRepository, AccessTokensRepository } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { bindThis } from '@/decorators.js';
import { envOption } from '@/env.js';
import endpoints from './endpoints.js';
import { ApiCallService } from './ApiCallService.js';
import { SignupApiService } from './SignupApiService.js';
import { SigninApiService } from './SigninApiService.js';
import { SigninWithPasskeyApiService } from './SigninWithPasskeyApiService.js';
import { decideCorsOptions } from './cors-decision.js';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { FastifyInstance, FastifyPluginOptions, FastifyReply, FastifyRequest } from 'fastify';

const API_BODY_LIMIT = 1024 * 1024;

type ApiEndpoint = Parameters<ApiCallService['handleRequest']>[0];
type ApiRequest = {
	Params: { '*': string };
	Body: Record<string, unknown>;
	Querystring: Record<string, unknown>;
};

@Injectable()
export class ApiServerService {
	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		@Inject(DI.accessTokensRepository)
		private accessTokensRepository: AccessTokensRepository,

		private userEntityService: UserEntityService,
		private apiCallService: ApiCallService,
		private signupApiService: SignupApiService,
		private signinApiService: SigninApiService,
		private signinWithPasskeyApiService: SigninWithPasskeyApiService,
	) {
		//this.createServer = this.createServer.bind(this);
	}

	@bindThis
	public createServer(fastify: FastifyInstance, _options: FastifyPluginOptions, done: (err?: Error) => void) {
		fastify.register(cors, {
			hook: 'preHandler',
			delegator: (req: FastifyRequest, cb) => {
				const corsDecision = decideCorsOptions(req, this.config.url);
				cb(null, corsDecision);
			},
		});

		fastify.register(multipart, {
			limits: {
				fileSize: this.config.maxFileSize,
				files: 1,
			},
		});

		fastify.register(fastifyCookie, {});

		// Prevent cache
		fastify.addHook('onRequest', (_request, reply, done) => {
			reply.header('Cache-Control', 'private, max-age=0, must-revalidate');
			done();
		});

		const dispatch = async (ep: ApiEndpoint, request: FastifyRequest<ApiRequest>, reply: FastifyReply) => {
			if (ep.meta.nativeGetOnly) {
				reply.header('Cache-Control', 'private, no-store');
				reply.header('Cross-Origin-Resource-Policy', 'same-origin');
				if (request.method !== 'GET') return reply.header('Allow', 'GET').code(405).send();
				if (request.url.includes('?') || request.body != null || request.headers['transfer-encoding'] ||
					(request.headers['content-length'] ?? '0') !== '0') return reply.code(400).send();
				if (!request.headers.authorization?.startsWith('Bearer ')) {
					return reply.header('WWW-Authenticate', 'Bearer realm="Misskey"').code(401).send();
				}
			}

			if (request.method === 'GET' && !ep.meta.allowGet) {
				reply.code(405);
				reply.send();
				return;
			}

			if (ep.meta.requireFile) {
				await this.apiCallService.handleMultipartRequest(ep, request, reply);
			} else {
				await this.apiCallService.handleRequest(ep, request, reply);
			}
			return reply;
		};

		const { routerOptions, bodyLimit } = fastify.initialConfig;
		const useSemicolonDelimiter = routerOptions && 'useSemicolonDelimiter' in routerOptions
			? routerOptions.useSemicolonDelimiter : fastify.initialConfig.useSemicolonDelimiter;
		const queryDelimiter = useSemicolonDelimiter ? /[?#;]/ : /[?#]/;
		const normalizeCase = (path: string) => routerOptions?.caseSensitive === false ? path.toLowerCase() : path;
		const prefix = normalizeCase(fastify.prefix.replace(/\/$/, '') + '/');
		const endpointMap = new Map<string, ApiEndpoint>();
		for (const endpoint of endpoints) {
			if (envOption.endpointAllowlist && !envOption.endpointAllowlist.has(endpoint.name)) continue;
			const ep: ApiEndpoint = {
				name: endpoint.name,
				meta: endpoint.meta,
				params: endpoint.params,
				exec: this.moduleRef.get('ep:' + endpoint.name, { strict: false }).exec,
			};

			// Upload routes inherited Fastify's parser limit. The production default is 1 MiB.
			if (ep.meta.requireFile && bodyLimit !== API_BODY_LIMIT) {
				fastify.all<ApiRequest>('/' + ep.name, (request, reply) => dispatch(ep, request, reply));
			} else {
				endpointMap.set(normalizeCase(ep.name), ep);
			}
		}

		// Match known endpoints before parsing the body. Misses still reach the original
		// GET/HEAD fallback, CORS OPTIONS route, or Fastify's default 404 as appropriate.
		fastify.addConstraintStrategy({
			name: 'misskeyApiEndpoint',
			storage: () => {
				const handlers = new Map();
				return {
					get: value => handlers.get(value) ?? null,
					set: (value, handler) => handlers.set(value, handler),
				};
			},
			deriveConstraint: request => {
				let path = request.url ?? '';
				if (!path.startsWith('/')) path = path.replace(/^https?:\/\/[^/]*\//, '/');
				const queryStart = path.search(queryDelimiter);
				if (queryStart !== -1) path = path.slice(0, queryStart);
				try {
					// Static routes decode URI characters but keep an encoded slash escaped.
					// Fastify's wildcard parameter decodes slashes too, so check the URI here.
					if (path.includes('%')) path = decodeURI(path);
				} catch {
					return undefined;
				}
				if (routerOptions?.ignoreDuplicateSlashes) path = path.replace(/\/\/+/g, '/');
				if (routerOptions?.ignoreTrailingSlash && path.endsWith('/')) path = path.slice(0, -1);
				path = normalizeCase(path);
				return path.startsWith(prefix) && endpointMap.has(path.slice(prefix.length)) ? true : undefined;
			},
		});

		fastify.all<ApiRequest>('/*', { bodyLimit: API_BODY_LIMIT, constraints: { misskeyApiEndpoint: true } }, async (request, reply) => {
			const ep = endpointMap.get(normalizeCase(request.params['*']));
			if (ep == null) throw new Error('Missing endpoint for matched API route');
			return dispatch(ep, request, reply);
		});

		fastify.post<{
			Body: {
				username: string;
				password: string;
				host?: string;
				invitationCode?: string;
				emailAddress?: string;
				'hcaptcha-response'?: string;
				'g-recaptcha-response'?: string;
				'turnstile-response'?: string;
				'm-captcha-response'?: string;
				'testcaptcha-response'?: string;
			}
		}>(
			'/signup',
			(request, reply) => this.signupApiService.signup(request, reply),
		);

		fastify.post<{
			Body: {
				username: string;
				password?: string;
				token?: string;
				credential?: AuthenticationResponseJSON;
				'hcaptcha-response'?: string;
				'g-recaptcha-response'?: string;
				'turnstile-response'?: string;
				'm-captcha-response'?: string;
				'testcaptcha-response'?: string;
			};
		}>(
			'/signin-flow',
			(request, reply) => this.signinApiService.signin(request, reply),
		);

		fastify.post<{
			Body: {
				credential?: AuthenticationResponseJSON;
				context?: string;
			};
		}>(
			'/signin-with-passkey',
			(request, reply) => this.signinWithPasskeyApiService.signin(request, reply),
		);

		fastify.post<{ Body: { code: string; } }>(
			'/signup-pending',
			(request, reply) => this.signupApiService.signupPending(request, reply),
		);

		fastify.get('/v1/instance/peers', async () => {
			const instances = await this.instancesRepository.find({
				select: { host: true },
				where: {
					suspensionState: 'none',
				},
			});

			return instances.map(instance => instance.host);
		});

		fastify.post<{ Params: { session: string; } }>('/miauth/:session/check', async (request) => {
			const token = await this.accessTokensRepository.findOneBy({
				session: request.params.session,
			});

			if (token && token.session != null && !token.fetched) {
				this.accessTokensRepository.update(token.id, {
					fetched: true,
				});

				return {
					ok: true,
					token: token.token,
					user: await this.userEntityService.pack(token.userId, { id: token.userId }, { schema: 'UserDetailed' }),
				};
			} else {
				return {
					ok: false,
				};
			}
		});

		fastify.all('/clear-browser-cache', (request, reply) => {
			if (['GET', 'POST'].includes(request.method)) {
				reply.header('Clear-Site-Data', '"cache", "prefetchCache", "prerenderCache", "executionContexts"');
				reply.code(204);
				reply.send();
			} else {
				reply.code(405);
				reply.send();
			}
		});

		// Make sure any unknown path under /api returns HTTP 404 Not Found,
		// because otherwise ClientServerService will return the base client HTML
		// page with HTTP 200.
		fastify.get('/*', (_request, reply) => {
			reply.code(404);
			// Mock ApiCallService.send's error handling
			reply.send({
				error: {
					message: 'Unknown API endpoint.',
					code: 'UNKNOWN_API_ENDPOINT',
					id: '2ca3b769-540a-4f08-9dd5-b5a825b6d0f1',
					kind: 'client',
				},
			});
		});

		done();
	}
}
