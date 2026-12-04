/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { getDefaultIntegrations } from '@sentry/node';
import { describe, expect, test, vi } from 'vitest';
import { SentryTelemetryAdapter, buildSentryIntegrations, buildSentryNodeOptions } from '@/core/telemetry/adapters/SentryTelemetryAdapter.js';

type TestIntegration = Parameters<ReturnType<typeof buildSentryIntegrations>>[0][number];

function testIntegration(name: string): TestIntegration {
	return { name };
}

describe('SentryTelemetryAdapter', () => {
	test('removes disabled integrations from Sentry defaults', () => {
		const integrations = buildSentryIntegrations({
			disabledIntegrations: ['Postgres'],
			enableNodeProfiling: false,
		});

		const result = integrations([
			testIntegration('Http'),
			testIntegration('Postgres'),
			testIntegration('Redis'),
		]);

		expect(result.map((integration: TestIntegration) => integration.name)).toEqual(['Http', 'Redis']);
	});

	test('removes unused instrumentation from the installed Sentry defaults', () => {
		const selectIntegrations = buildSentryIntegrations({ enableNodeProfiling: false });
		const defaults = getDefaultIntegrations({ tracesSampleRate: 1 });
		const names = selectIntegrations(defaults).map(({ name }) => name);

		expect(names).toEqual(expect.arrayContaining([
			'Fastify', 'Http', 'Postgres', 'Redis', 'NodeFetch', 'OnUncaughtException', 'OnUnhandledRejection',
		]));
		expect(defaults.map(({ name }) => name).filter(name => !names.includes(name))).toEqual([
			'Express', 'Graphql', 'Hono', 'Mongo', 'Mongoose', 'Mysql', 'Mysql2', 'Prisma', 'Hapi', 'Koa',
			'Connect', 'Tedious', 'GenericPool', 'Kafka', 'Amqplib', 'LruMemoizer', 'LangChain', 'LangGraph',
			'VercelAI', 'OpenAI', 'Anthropic_AI', 'Google_GenAI', 'PostgresJs', 'Firebase',
		]);
	});

	test('does not load the profiling module when profiling is disabled', async () => {
		const loadProfiling = vi.fn(() => ({ nodeProfilingIntegration: vi.fn() }));
		vi.doMock('@sentry/node', () => ({ init: vi.fn() }));
		vi.doMock('@sentry/profiling-node', loadProfiling);

		try {
			await SentryTelemetryAdapter.create({ enableNodeProfiling: false, options: {} });
			expect(loadProfiling).not.toHaveBeenCalled();
		} finally {
			vi.doUnmock('@sentry/node');
			vi.doUnmock('@sentry/profiling-node');
		}
	});

	test('keeps profiling integration when enabled', () => {
		const integrations = buildSentryIntegrations({
			disabledIntegrations: [],
			enableNodeProfiling: true,
			nodeProfilingIntegration: () => testIntegration('ProfilingIntegration'),
		});

		const result = integrations([testIntegration('Http')]);

		expect(result.map((integration: TestIntegration) => integration.name)).toEqual(['Http', 'ProfilingIntegration']);
	});

	test('warns about unknown disabled integration names without removing defaults', () => {
		const warn = vi.fn();
		const integrations = buildSentryIntegrations({
			disabledIntegrations: ['Unknown'],
			enableNodeProfiling: false,
			warn,
		});

		const result = integrations([testIntegration('Http')]);

		expect(result.map((integration: TestIntegration) => integration.name)).toEqual(['Http']);
		expect(warn).toHaveBeenCalledWith('Unknown Sentry integration configured in sentryForBackend.disabledIntegrations: Unknown');
	});

	test('disables outbound trace propagation by default', () => {
		const options = buildSentryNodeOptions({
			enableNodeProfiling: false,
			options: {},
		});

		expect(options.tracePropagationTargets).toEqual([]);
	});

	test('allows explicit tracePropagationTargets to override the default', () => {
		const options = buildSentryNodeOptions({
			enableNodeProfiling: false,
			options: {
				tracePropagationTargets: ['^https://internal\\.example/'],
			},
		});

		expect(options.tracePropagationTargets).toEqual(['^https://internal\\.example/']);
	});
});

describe('SentryTelemetryAdapter trace context', () => {
	test('returns the active span context for log enrichment', async () => {
		const activeSpan = {
			spanContext: () => ({
				traceId: '0123456789abcdef0123456789abcdef',
				spanId: '0123456789abcdef',
				traceFlags: 0,
			}),
		};
		vi.doMock('@sentry/node', () => ({
			init: vi.fn(),
			close: vi.fn(),
			getActiveSpan: vi.fn(() => activeSpan),
		}));
		vi.doMock('@sentry/profiling-node', () => ({
			nodeProfilingIntegration: vi.fn(),
		}));

		const adapter = await SentryTelemetryAdapter.create({
			enableNodeProfiling: false,
			options: {},
		});

		expect(adapter.getActiveTraceContext()).toEqual({
			traceId: '0123456789abcdef0123456789abcdef',
			spanId: '0123456789abcdef',
			traceFlags: 0,
		});

		vi.doUnmock('@sentry/node');
		vi.doUnmock('@sentry/profiling-node');
	});
});

describe('SentryTelemetryAdapter.runWithoutActiveSpan', () => {
	test.each([
		{ activeSpan: undefined, state: 'without an active span' },
		{ activeSpan: {}, state: 'with an active span' },
	])('preserves callback results and errors $state', async ({ activeSpan }) => {
		const withActiveSpan = vi.fn((_span: null, fn: () => unknown) => fn());
		vi.doMock('@sentry/node', () => ({
			init: vi.fn(),
			getActiveSpan: vi.fn(() => activeSpan),
			withActiveSpan,
		}));
		vi.doMock('@sentry/profiling-node', () => ({
			nodeProfilingIntegration: vi.fn(),
		}));

		try {
			const adapter = await SentryTelemetryAdapter.create({
				enableNodeProfiling: false,
				options: {},
			});
			const value = { result: true };
			const error = new Error('callback failed');
			const returnValue = vi.fn(() => value);
			const throwError = vi.fn(() => { throw error; });

			expect(adapter.runWithoutActiveSpan(returnValue)).toBe(value);
			expect(() => adapter.runWithoutActiveSpan(throwError)).toThrow(expect.toSatisfy((thrown: unknown) => thrown === error));
			expect(returnValue).toHaveBeenCalledOnce();
			expect(throwError).toHaveBeenCalledOnce();
			if (activeSpan == null) {
				expect(withActiveSpan).not.toHaveBeenCalled();
			} else {
				expect(withActiveSpan.mock.calls).toEqual([[null, returnValue], [null, throwError]]);
			}
		} finally {
			vi.doUnmock('@sentry/node');
			vi.doUnmock('@sentry/profiling-node');
		}
	});
});

describe('SentryTelemetryAdapter.shutdown', () => {
	test('bounds Sentry.close() with a timeout so a stuck transport cannot hang process shutdown', async () => {
		const close = vi.fn().mockResolvedValue(true);
		vi.doMock('@sentry/node', () => ({
			init: vi.fn(),
			close,
		}));
		vi.doMock('@sentry/profiling-node', () => ({
			nodeProfilingIntegration: vi.fn(),
		}));

		const adapter = await SentryTelemetryAdapter.create({
			enableNodeProfiling: false,
			options: {},
		});
		await adapter.shutdown();

		expect(close).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledWith(expect.any(Number));
		expect(close.mock.calls[0][0]).toBeGreaterThan(0);

		vi.doUnmock('@sentry/node');
		vi.doUnmock('@sentry/profiling-node');
	});
});
