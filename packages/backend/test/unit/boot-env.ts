/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const modes = ['MK_ONLY_QUEUE', 'MK_ONLY_SERVER', 'MK_ONLY_STREAMING'] as const;
const loadEnv = async () => (await import('@/env.js')).envOption;

describe('role-specific boot environment', () => {
	beforeEach(() => {
		vi.resetModules();
		for (const key of [...modes, 'MK_HEALTH_CHECK_PORT']) vi.stubEnv(key, undefined);
	});

	afterEach(() => vi.unstubAllEnvs());

	test('defaults to the normal role with no health check port', async () => {
		expect(await loadEnv()).toMatchObject({
			onlyQueue: false,
			onlyServer: false,
			onlyStreaming: false,
			healthCheckPort: undefined,
		});
	});

	test('enables the streaming-only role', async () => {
		vi.stubEnv('MK_ONLY_STREAMING', 'true');
		expect((await loadEnv()).onlyStreaming).toBe(true);
	});

	test.each([1, 3000, 65535])('parses port %i', async port => {
		vi.stubEnv('MK_HEALTH_CHECK_PORT', String(port));
		expect((await loadEnv()).healthCheckPort).toBe(port);
	});

	test.each(['', '0', '65536', '-1', '1.5', '1e3', '0xff', '3000abc', ' 3000 '])('rejects invalid port %j', async value => {
		vi.stubEnv('MK_HEALTH_CHECK_PORT', value);
		await expect(loadEnv()).rejects.toThrow('MK_HEALTH_CHECK_PORT must be an integer from 1 to 65535');
	});

	test.each([
		[modes[0], modes[1]],
		[modes[0], modes[2]],
		[modes[1], modes[2]],
	])('rejects %s and %s together', async (first, second) => {
		vi.stubEnv(first, 'true');
		vi.stubEnv(second, 'true');
		await expect(loadEnv()).rejects.toThrow(`${first}, ${second} are mutually exclusive`);
	});
});
