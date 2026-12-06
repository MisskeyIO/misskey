/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { getDefaultIntegrations } from '@sentry/node';
import { describe, expect, test } from 'vitest';
import { buildSentryNodeOptions } from './SentryTelemetryAdapter.js';

describe('buildSentryNodeOptions', () => {
	test('disables ESM loader hooks and samples all traces by default', () => {
		const options = buildSentryNodeOptions({ enableNodeProfiling: false, options: {} });

		expect(options.registerEsmLoaderHooks).toBe(false);
		expect(options.tracesSampleRate).toBe(1.0);
		expect(options.profilesSampleRate).toBe(1.0);
	});

	test('honors explicit ESM loader and trace sampling settings', () => {
		const options = buildSentryNodeOptions({
			enableNodeProfiling: false,
			options: { registerEsmLoaderHooks: true, tracesSampleRate: 0.05 },
		});

		expect(options.registerEsmLoaderHooks).toBe(true);
		expect(options.tracesSampleRate).toBe(0.05);
		expect(options.profilesSampleRate).toBe(1.0);
	});

	test('disables default performance integrations and omits profile sampling for a null trace rate', () => {
		const options = buildSentryNodeOptions({
			enableNodeProfiling: false,
			options: { tracesSampleRate: null },
		});

		expect(options.tracesSampleRate).toBeUndefined();
		expect(options).not.toHaveProperty('profilesSampleRate');
		const names = getDefaultIntegrations(options).map(({ name }) => name);
		expect(names).toContain('OnUncaughtException');
		expect(names).not.toContain('Fastify');
	});

	test('preserves explicit profile sampling for a null trace rate', () => {
		const options = buildSentryNodeOptions({
			enableNodeProfiling: false,
			options: { tracesSampleRate: null, profilesSampleRate: 0.25 },
		});

		expect(options.profilesSampleRate).toBe(0.25);
	});
});
