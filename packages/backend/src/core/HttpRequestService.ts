/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as stream from 'node:stream';
import ipaddr from 'ipaddr.js';
import CacheableLookup from 'cacheable-lookup';
import fetch, { AbortError, FetchError, isRedirect } from 'node-fetch';
import { HttpProxyAgent, HttpsProxyAgent } from 'hpagent';
import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { UtilityService } from '@/core/UtilityService.js';
import { StatusError } from '@/misc/status-error.js';
import { bindThis } from '@/decorators.js';
import { validateContentTypeSetAsActivityPub } from '@/core/activitypub/misc/validator.js';
import type { IObject } from '@/core/activitypub/type.js';
import type { EntryObject } from 'cacheable-lookup';
import type { BodyInit, Response } from 'node-fetch';

export type HttpRequestSendOptions = {
	throwErrorWhenResponseNotOk: boolean;
	validators?: ((res: Response) => void)[];
};

const maxDrainBytes = 4096;
const maxDrainTime = 75;

export function discardResponseBody(res: Response): void {
	if (res.body instanceof stream.Readable) drainResponseBody(res.body);
}

function drainResponseBody(body: stream.Readable, timeout = maxDrainTime): void {
	if (body.readableEnded || body.closed) return;

	let bytes = 0;
	const timer = setTimeout(stop, timeout).unref();

	function stop(): void {
		clearTimeout(timer);
		body.destroy();
	}

	function cleanup(): void {
		clearTimeout(timer);
		body.off('data', onData);
		body.off('error', stop);
		body.off('end', cleanup);
		body.off('close', cleanup);
	}

	function onData(chunk: Buffer): void {
		bytes += chunk.length;
		if (bytes > maxDrainBytes) stop();
	}

	body.on('error', stop);
	body.once('end', cleanup);
	body.once('close', cleanup);
	if (timeout <= 0) stop();
	else body.on('data', onData);
}

function assertOkStatus(status: number, statusText: string): void {
	if (status < 200 || status >= 300) {
		throw new StatusError(`${status} ${statusText}`, status, statusText);
	}
}

function canSendStatusOnly(url: URL): boolean {
	return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
}

class HttpRequestServiceAgent extends http.Agent {
	constructor(
		private config: Config,
		options?: http.AgentOptions,
	) {
		super(options);
	}

	@bindThis
	public createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, stream: stream.Duplex) => void): stream.Duplex {
		const socket = super.createConnection(options, callback);

		if (socket == null) {
			throw new Error('Failed to create socket');
		}

		socket.on('connect', () => {
			if (socket instanceof net.Socket && process.env.NODE_ENV === 'production') {
				const address = socket.remoteAddress;
				if (address && ipaddr.isValid(address)) {
					if (this.isPrivateIp(address)) {
						socket.destroy(new Error(`Blocked address: ${address}`));
					}
				}
			}
		});

		return socket;
	}

	@bindThis
	private isPrivateIp(ip: string): boolean {
		const parsedIp = ipaddr.parse(ip);

		for (const net of this.config.allowedPrivateNetworks ?? []) {
			const cidr = ipaddr.parseCIDR(net);
			if (cidr[0].kind() === parsedIp.kind() && parsedIp.match(ipaddr.parseCIDR(net))) {
				return false;
			}
		}

		return parsedIp.range() !== 'unicast';
	}
}

class HttpsRequestServiceAgent extends https.Agent {
	constructor(
		private config: Config,
		options?: https.AgentOptions,
	) {
		super(options);
	}

	@bindThis
	public createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, stream: stream.Duplex) => void): stream.Duplex {
		const socket = super.createConnection(options, callback);

		if (socket == null) {
			throw new Error('Failed to create socket');
		}

		socket.on('connect', () => {
			if (socket instanceof net.Socket && process.env.NODE_ENV === 'production') {
				const address = socket.remoteAddress;
				if (address && ipaddr.isValid(address)) {
					if (this.isPrivateIp(address)) {
						socket.destroy(new Error(`Blocked address: ${address}`));
					}
				}
			}
		});

		return socket;
	}

	@bindThis
	private isPrivateIp(ip: string): boolean {
		const parsedIp = ipaddr.parse(ip);

		for (const net of this.config.allowedPrivateNetworks ?? []) {
			const cidr = ipaddr.parseCIDR(net);
			if (cidr[0].kind() === parsedIp.kind() && parsedIp.match(ipaddr.parseCIDR(net))) {
				return false;
			}
		}

		return parsedIp.range() !== 'unicast';
	}
}

// CacheableLookup owns expiration. Bound the number of entries across all direct agents.
class DnsCache extends Map<string, EntryObject[]> {
	public override set(hostname: string, entries: EntryObject[]): this {
		this.delete(hostname);
		if (this.size >= 4096) {
			const oldest = this.keys().next();
			if (!oldest.done) this.delete(oldest.value);
		}
		return super.set(hostname, entries);
	}
}

@Injectable()
export class HttpRequestService {
	/**
	 * Get http non-proxy agent (without local address filtering)
	 */
	private readonly httpNative: http.Agent;

	/**
	 * Get https non-proxy agent (without local address filtering)
	 */
	private readonly httpsNative: https.Agent;

	/**
	 * Get http non-proxy agent
	 */
	private readonly http: http.Agent;

	/**
	 * Get https non-proxy agent
	 */
	private readonly https: https.Agent;

	/**
	 * Get http proxy or non-proxy agent
	 */
	public readonly httpAgent: http.Agent;

	/**
	 * Get https proxy or non-proxy agent
	 */
	public readonly httpsAgent: https.Agent;

	constructor(
		@Inject(DI.config)
		private config: Config,

		private utilityService: UtilityService,
	) {
		const cache = new CacheableLookup({
			cache: new DnsCache(),
			maxTtl: 300,	// 5 minutes
			fallbackDuration: 0,
			errorTtl: 30,	// 30secs
			lookup: false,	// nativeのdns.lookupにfallbackしない
		});

		const socketOptions = {
			keepAlive: true,
			keepAliveMsecs: 30 * 1000,
			maxSockets: 512,
			maxTotalSockets: 2048,
			maxFreeSockets: 16,
			// Reclaim idle sockets for other origins before a queued fetch times out.
			timeout: 4000,
		};

		const agentOption = {
			...socketOptions,
			lookup: cache.lookup as unknown as net.LookupFunction,
			localAddress: config.outgoingAddress,
		};

		this.httpNative = new http.Agent(agentOption);

		this.httpsNative = new https.Agent(agentOption);

		this.http = new HttpRequestServiceAgent(config, agentOption);

		this.https = new HttpsRequestServiceAgent(config, agentOption);

		this.httpAgent = config.proxy
			? new HttpProxyAgent({
				...socketOptions,
				proxy: config.proxy,
				localAddress: config.outgoingAddress,
			})
			: this.http;

		this.httpsAgent = config.proxy
			? new HttpsProxyAgent({
				...socketOptions,
				proxy: config.proxy,
				localAddress: config.outgoingAddress,
			})
			: this.https;
	}

	/**
	 * Get agent by URL
	 * @param url URL
	 * @param bypassProxy Always bypass proxy
	 * @param isLocalAddressAllowed
	 */
	@bindThis
	public getAgentByUrl(url: URL, bypassProxy = false, isLocalAddressAllowed = false): http.Agent | https.Agent {
		if (bypassProxy || (this.config.proxyBypassHosts ?? []).includes(url.hostname)) {
			if (isLocalAddressAllowed) {
				return url.protocol === 'http:' ? this.httpNative : this.httpsNative;
			}
			return url.protocol === 'http:' ? this.http : this.https;
		} else {
			if (isLocalAddressAllowed && (!this.config.proxy)) {
				return url.protocol === 'http:' ? this.httpNative : this.httpsNative;
			}
			return url.protocol === 'http:' ? this.httpAgent : this.httpsAgent;
		}
	}

	/**
	 * Get agent for http by URL
	 * @param url URL
	 * @param isLocalAddressAllowed
	 */
	@bindThis
	public getAgentForHttp(url: URL, isLocalAddressAllowed = false): http.Agent {
		if ((this.config.proxyBypassHosts ?? []).includes(url.hostname)) {
			return isLocalAddressAllowed
				? this.httpNative
				: this.http;
		} else {
			return this.httpAgent;
		}
	}

	/**
	 * Get agent for https by URL
	 * @param url URL
	 * @param isLocalAddressAllowed
	 */
	@bindThis
	public getAgentForHttps(url: URL, isLocalAddressAllowed = false): https.Agent {
		if ((this.config.proxyBypassHosts ?? []).includes(url.hostname)) {
			return isLocalAddressAllowed
				? this.httpsNative
				: this.https;
		} else {
			return this.httpsAgent;
		}
	}

	@bindThis
	public async getActivityJson(url: string, isLocalAddressAllowed = false): Promise<IObject> {
		const res = await this.send(url, {
			method: 'GET',
			headers: {
				Accept: 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
			},
			timeout: 5000,
			size: 1024 * 256,
			isLocalAddressAllowed: isLocalAddressAllowed,
		}, {
			throwErrorWhenResponseNotOk: true,
			validators: [validateContentTypeSetAsActivityPub],
		});

		const finalUrl = res.url; // redirects may have been involved
		const activity = await res.json() as IObject;

		this.utilityService.assertActivityRelatedToUrl(activity, finalUrl);

		return activity;
	}

	@bindThis
	public async getJson<T = unknown>(url: string, accept = 'application/json, */*', headers?: Record<string, string>, isLocalAddressAllowed = false): Promise<T> {
		const res = await this.send(url, {
			method: 'GET',
			headers: Object.assign({
				Accept: accept,
			}, headers ?? {}),
			timeout: 5000,
			size: 1024 * 256,
			isLocalAddressAllowed: isLocalAddressAllowed,
		});

		return await res.json() as T;
	}

	@bindThis
	public async getHtml(url: string, accept = 'text/html, */*', headers?: Record<string, string>, isLocalAddressAllowed = false): Promise<string> {
		const res = await this.send(url, {
			method: 'GET',
			headers: Object.assign({
				Accept: accept,
			}, headers ?? {}),
			timeout: 5000,
			isLocalAddressAllowed: isLocalAddressAllowed,
		});

		return await res.text();
	}

	@bindThis
	public async send(
		url: string,
		args: {
			method?: string,
			body?: BodyInit,
			headers?: Record<string, string>,
			timeout?: number,
			size?: number,
			isLocalAddressAllowed?: boolean,
		} = {},
		extra: HttpRequestSendOptions = {
			throwErrorWhenResponseNotOk: true,
			validators: [],
		},
	): Promise<Response> {
		const timeout = args.timeout ?? 5000;

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeout);
		let res: Response | undefined;
		try {
			const bearcaps = url.startsWith('bear:?') ? this.parseBearcaps(url) : undefined;
			const isLocalAddressAllowed = args.isLocalAddressAllowed ?? false;

			res = await fetch(bearcaps?.url ?? url, {
				method: args.method ?? 'GET',
				headers: {
					'User-Agent': this.config.userAgent,
					...(args.headers ?? {}),
					...(bearcaps?.token ? { Authorization: `Bearer ${bearcaps.token}` } : {}),
				},
				body: args.body,
				size: args.size ?? 10 * 1024 * 1024,
				agent: (url) => this.getAgentByUrl(url, false, isLocalAddressAllowed),
				signal: controller.signal,
			});

			if (extra.throwErrorWhenResponseNotOk) assertOkStatus(res.status, res.statusText);

			if (res.ok) {
				for (const validator of (extra.validators ?? [])) {
					validator(res);
				}
			}

			// Keep the deadline active while the caller reads the body.
			const body = res.body;
			if (body instanceof stream.Readable && !body.closed) {
				body.once('close', () => clearTimeout(timer));
			} else {
				clearTimeout(timer);
			}

			return res;
		} catch (error) {
			clearTimeout(timer);
			if (res) discardResponseBody(res);
			throw error;
		}
	}

	@bindThis
	public async sendStatusOnly(url: string, args: { body: string; headers: Record<string, string>; timeout?: number }): Promise<void> {
		let target = new URL(url);
		if (!canSendStatusOnly(target)) {
			discardResponseBody(await this.send(url, { ...args, method: 'POST' }));
			return;
		}

		const timeout = args.timeout ?? 5000;
		const deadline = performance.now() + timeout;
		const controller = new AbortController();
		let rejectRequest: ((error: Error) => void) | undefined;
		const timer = setTimeout(() => {
			rejectRequest?.(new AbortError('The operation was aborted.'));
			controller.abort();
		}, timeout);
		try {
			const headers: Record<string, string> = {
				accept: '*/*',
				'accept-encoding': 'gzip, deflate, br',
				'content-type': 'text/plain;charset=UTF-8',
				'user-agent': this.config.userAgent,
			};
			for (const [name, value] of Object.entries(args.headers)) headers[name.toLowerCase()] = value;
			headers['content-length'] = String(Buffer.byteLength(args.body));

			let method = 'POST';
			let body: string | undefined = args.body;
			for (let redirects = 0; ; redirects++) {
				const current = target;
				const { promise, resolve, reject } = Promise.withResolvers<http.IncomingMessage>();
				rejectRequest = reject;

				const transport = current.protocol === 'https:' ? https : http;
				const req = transport.request(current, {
					method,
					path: current.pathname + (current.search || (current.href.split('#', 1)[0].endsWith('?') ? '?' : '')),
					agent: this.getAgentByUrl(current),
					headers,
					signal: controller.signal,
				}, res => {
					req.setTimeout(0);
					drainResponseBody(res, Math.min(maxDrainTime, deadline - performance.now()));
					resolve(res);
				});
				req.on('error', (error: NodeJS.ErrnoException) => {
					reject(new FetchError(`request to ${current.href} failed, reason: ${error.message}`, 'system', { code: error.code, syscall: error.syscall }));
				});
				req.end(body);

				const response = await promise;
				const status = response.statusCode!;
				const location = isRedirect(status) ? response.headersDistinct.location?.join(', ') : undefined;
				if (location === undefined) {
					assertOkStatus(status, response.statusMessage ?? '');
					return;
				}

				try {
					target = new URL(location.trim(), current);
				} catch {
					throw new FetchError(`uri requested responds with an invalid redirect URL: ${location}`, 'invalid-redirect');
				}
				if (redirects === 20) {
					throw new FetchError(`maximum redirect reached at: ${current.href}`, 'max-redirect');
				}
				if (current.protocol !== target.protocol || (current.hostname !== target.hostname && !target.hostname.endsWith(`.${current.hostname}`))) {
					for (const name of ['authorization', 'www-authenticate', 'cookie', 'cookie2']) delete headers[name];
				}
				if (status === 303 || status === 301 || status === 302) {
					method = 'GET';
					body = undefined;
					delete headers['content-length'];
				}
				if (!canSendStatusOnly(target)) {
					const res = await fetch(target, {
						method,
						body,
						headers,
						agent: (redirectUrl) => this.getAgentByUrl(redirectUrl, false, false),
						signal: controller.signal,
					});
					discardResponseBody(res);
					assertOkStatus(res.status, res.statusText);
					return;
				}
			}
		} finally {
			clearTimeout(timer);
		}
	}

	// Bearcaps https://docs.joinmastodon.org/spec/bearcaps/
	// bear:?t=<token>&u=https://example.com/foo'
	// -> GET https://example.com/foo Authorization: Bearer <token>
	private parseBearcaps(url: string): { url: string, token: string | undefined } | undefined {
		const params = new URLSearchParams(url.split('?')[1]);
		const destination = params.get('u');
		if (destination == null) return undefined;

		return {
			url: destination,
			token: params.get('t') ?? undefined,
		};
	}
}
