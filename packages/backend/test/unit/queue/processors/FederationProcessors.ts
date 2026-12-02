/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import httpSignature from '@peertube/http-signature';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LoggerService } from '@/core/LoggerService.js';
import { logManager } from '@/logging/logging-runtime.js';
import { envOption } from '@/env.js';
import { QueueLoggerService } from '@/queue/QueueLoggerService.js';
import { DeliverProcessorService } from '@/queue/processors/DeliverProcessorService.js';
import { InboxProcessorService } from '@/queue/processors/InboxProcessorService.js';

const queueLogger = new QueueLoggerService(new LoggerService());

describe('InboxProcessorService debug logging', () => {
	const quiet = envOption.quiet;
	beforeEach(() => { envOption.quiet = false; });
	afterEach(() => {
		envOption.quiet = quiet;
		logManager.configure();
	});

	test.each(['info', 'debug'] as const)('respects the %s threshold for both activity dumps', async level => {
		logManager.configure({ level: 'info', domains: { 'queue.inbox': level } });
		const actor = 'https://remote.example/users/alice';
		const auth = { user: { uri: actor }, key: { keyPem: 'fake-key' } };
		const signedActivity = {
			'@context': 'https://www.w3.org/ns/activitystreams',
			type: 'Create',
			actor,
			signature: { type: 'RsaSignature2017', creator: actor + '#key' },
		};
		const compacted = { ...signedActivity, type: 'Compacted' };
		vi.spyOn(httpSignature, 'verifySignature').mockReturnValue(false);
		const stringify = vi.spyOn(JSON, 'stringify');
		const processor = new InboxProcessorService(
			{} as never,
			{
				toPuny: (host: string) => host,
				extractHost: (url: string) => new URL(url).hostname,
				isFederationAllowedHost: () => true,
			} as never,
			{} as never,
			{} as never,
			{} as never,
			{
				use: () => ({
					compact: async () => compacted,
					checkForForbiddenDirectives: vi.fn(),
					freeze: vi.fn(),
					verifyRsaSignature2017: async () => true,
				}),
			} as never,
			{ resolvePerson: async () => null } as never,
			{ getAuthUserFromKeyId: async () => auth } as never,
			{} as never,
			{} as never,
			{} as never,
			queueLogger,
		);

		await expect(processor.process({
			data: { signature: { keyId: actor + '#key' }, activity: signedActivity },
		} as never)).rejects.toThrow('activity id is not a string');

		const prettyPrinted = stringify.mock.calls.filter(([, , space]) => space === 2);
		if (level === 'info') {
			expect(prettyPrinted).toEqual([]);
		} else {
			expect(prettyPrinted.map(([activity]) => activity.type)).toEqual(['Create', 'Compacted']);
			expect(prettyPrinted.every(([activity]) => !Object.hasOwn(activity, '@context'))).toBe(true);
		}
	});
});

describe('DeliverProcessorService suspended hosts', () => {
	function setup() {
		const find = vi.fn<() => Promise<{ host: string }[]>>();
		const processor = new DeliverProcessorService(
			{} as never,
			{ find } as never,
			{ isItemListedIn: () => false, normalizeHost: () => 'remote.example' } as never,
			{} as never,
			{} as never,
			{} as never,
			{} as never,
			{} as never,
			{} as never,
			queueLogger,
		);
		const run = () => processor.process({ data: { to: 'https://remote.example:8443/inbox' } } as never);
		return { find, processor, run };
	}

	test('shares one refresh and checks the cached Set for each job', async () => {
		const { find, processor, run } = setup();
		const fetch = Promise.withResolvers<{ host: string }[]>();
		find.mockReturnValueOnce(fetch.promise);

		const pending = Promise.all([run(), run(), run()]);
		expect(find).toHaveBeenCalledOnce();
		expect(find).toHaveBeenCalledWith(expect.objectContaining({ select: { host: true } }));
		const host = vi.fn(() => 'remote.example');
		fetch.resolve([{ get host() { return host(); } }, { host: 'remote.example' }]);
		expect(await pending).toEqual(Array(3).fill('skip (suspended)'));
		expect(await run()).toBe('skip (suspended)');
		expect(find).toHaveBeenCalledOnce();
		expect(host).toHaveBeenCalledOnce();
		const cache = (processor as unknown as { suspendedHostsCache: { get: () => Set<string> } }).suspendedHostsCache;
		expect(cache.get()).toEqual(new Set(['remote.example']));
	});

	test('allows a new refresh after a shared lookup fails', async () => {
		const { find, run } = setup();
		const error = new Error('database unavailable');
		find.mockRejectedValueOnce(error).mockResolvedValueOnce([{ host: 'remote.example' }]);

		const failures = await Promise.allSettled([run(), run()]);
		expect(failures).toEqual(Array(2).fill({ status: 'rejected', reason: error }));
		expect(find).toHaveBeenCalledOnce();
		await expect(run()).resolves.toBe('skip (suspended)');
		expect(find).toHaveBeenCalledTimes(2);
	});
});
