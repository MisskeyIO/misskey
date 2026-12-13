/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { LogTraceContext } from '@/logging/types.js';
import type * as SentryNode from '@sentry/node';
import type { NodeOptions } from '@sentry/node';
import type { SentryBackendConfig, TelemetryAdapter, TelemetryCaptureMessageOptions } from './TelemetryAdapter.js';

// Sentryのtransportが詰まってもプロセス終了を妨げないようにする。
const DEFAULT_SHUTDOWN_TIMEOUT = 5000;

// Sentry 10.65 default performance integrations for libraries absent from the runtime backend.
// Redis covers ioredis too. The API runs on Fastify.
const DEFAULT_DISABLED_SENTRY_INTEGRATIONS = new Set([
	'Express',
	'Graphql',
	'Hono',
	'Mongo',
	'Mongoose',
	'Mysql',
	'Mysql2',
	'Prisma',
	'Hapi',
	'Koa',
	'Connect',
	'Tedious',
	'GenericPool',
	'Kafka',
	'Amqplib',
	'LruMemoizer',
	'LangChain',
	'LangGraph',
	'VercelAI',
	'OpenAI',
	'Anthropic_AI',
	'Google_GenAI',
	'PostgresJs', // The pg driver uses the Postgres integration.
	'Firebase',
]);

type SentryIntegrationsOption = NonNullable<NodeOptions['integrations']>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SentryIntegrationFactory = Extract<SentryIntegrationsOption, (integrations: any[]) => any[]>;
type SentryIntegration = Parameters<SentryIntegrationFactory>[0][number];
type SentryNodeOptions = NodeOptions;

type BuildSentryIntegrationsOptions = {
	disabledIntegrations?: string[];
	enableNodeProfiling: boolean;
	nodeProfilingIntegration?: () => SentryIntegration;
	httpIntegration?: () => SentryIntegration;
	warn?: (message: string) => void;
};

export function buildSentryIntegrations(options: BuildSentryIntegrationsOptions): SentryIntegrationFactory {
	return (defaults) => {
		const disabledIntegrations = new Set(options.disabledIntegrations ?? []);
		const defaultIntegrationNames = new Set(defaults.map((integration) => integration.name));
		const unknownIntegrations = [...disabledIntegrations].filter((name) => !defaultIntegrationNames.has(name));

		if (unknownIntegrations.length > 0) {
			(options.warn ?? console.warn)(`Unknown Sentry integration configured in sentryForBackend.disabledIntegrations: ${unknownIntegrations.join(', ')}`);
		}

		return [
			...defaults.filter(({ name }) => !DEFAULT_DISABLED_SENTRY_INTEGRATIONS.has(name) && !disabledIntegrations.has(name))
				.map(integration => integration.name === 'Http' && options.httpIntegration != null ? options.httpIntegration() : integration),
			...(options.enableNodeProfiling && options.nodeProfilingIntegration != null ? [options.nodeProfilingIntegration()] : []),
		];
	};
}

export function buildSentryNodeOptions(
	config: SentryBackendConfig,
	nodeProfilingIntegration?: () => SentryIntegration,
	httpIntegration?: () => SentryIntegration,
): SentryNodeOptions {
	const { tracesSampleRate, profilesSampleRate, ...options } = {
		// Do not send Sentry trace headers to remote ActivityPub/Webhook/etc. hosts by default.
		// Admins can opt in for trusted internal services via sentryForBackend.options.
		tracePropagationTargets: [],

		// Performance Monitoring
		tracesSampleRate: 1.0, //  Capture 100% of the transactions

		// Set sampling rate for profiling - this is relative to tracesSampleRate
		profilesSampleRate: 1.0,

		maxBreadcrumbs: 0,
		registerEsmLoaderHooks: false,

		...config.options,
	};

	return {
		...options,
		tracesSampleRate: tracesSampleRate ?? undefined,
		...(tracesSampleRate == null && config.options?.profilesSampleRate == null ? {} : { profilesSampleRate }),
		integrations: buildSentryIntegrations({
			disabledIntegrations: config.disabledIntegrations,
			enableNodeProfiling: config.enableNodeProfiling,
			nodeProfilingIntegration,
			httpIntegration,
		}),
	};
}

export class SentryTelemetryAdapter implements TelemetryAdapter {
	private constructor(
		private readonly Sentry: typeof SentryNode,
	) {
	}

	public static async create(config: SentryBackendConfig): Promise<SentryTelemetryAdapter> {
		const Sentry = await import('@sentry/node');
		const nodeProfilingIntegration = config.enableNodeProfiling ? (await import('@sentry/profiling-node')).nodeProfilingIntegration : undefined;

		Sentry.init(buildSentryNodeOptions(
			config,
			nodeProfilingIntegration,
			// Avoid buffering request bodies even when the request is unsampled.
			() => Sentry.httpIntegration({ maxIncomingRequestBodySize: 'none' }),
		));

		return new SentryTelemetryAdapter(Sentry);
	}

	public captureMessage(message: string, opts: TelemetryCaptureMessageOptions): void {
		this.Sentry.captureMessage(message, {
			level: opts.level,
			...(opts.userId != null ? { user: { id: opts.userId } } : {}),
			extra: opts.extra,
		});
	}

	/** activeなSpanの識別子を、Logging基盤で扱える形式へ変換します。 */
	public getActiveTraceContext(): LogTraceContext | undefined {
		const activeSpan = this.Sentry.getActiveSpan();
		if (activeSpan == null) return undefined;

		const { traceId, spanId, traceFlags } = activeSpan.spanContext();
		return { traceId, spanId, traceFlags };
	}

	public startSpan<T>(name: string, fn: () => T): T {
		return this.Sentry.startSpan({ name }, fn);
	}

	public runWithoutActiveSpan<T>(fn: () => T): T {
		if (this.Sentry.getActiveSpan() == null) return fn();
		return this.Sentry.withActiveSpan(null, fn);
	}

	public async shutdown(): Promise<void> {
		// timeout未指定だとtransportのflushが詰まった際にプロセス終了を妨げるため、上限時間を設ける。
		await this.Sentry.close(DEFAULT_SHUTDOWN_TIMEOUT);
	}
}
