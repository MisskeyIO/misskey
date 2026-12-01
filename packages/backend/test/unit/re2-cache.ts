/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import { UtilityService } from '@/core/UtilityService.js';
import { testRe2 } from '@/misc/re2-cache.js';
import { UrlPreviewService } from '@/server/web/UrlPreviewService.js';
import type { Config } from '@/config.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';
import type { LoggerService } from '@/core/LoggerService.js';
import type { MiMeta } from '@/models/Meta.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type RE2 from 're2';

const compileRe2 = vi.hoisted(() => vi.fn<(source: string, flags: string) => RE2>());

vi.mock('re2', async (importOriginal) => {
	const { default: NativeRe2 } = await importOriginal<{ default: typeof RE2; }>();
	compileRe2.mockImplementation((source, flags) => new NativeRe2(source, flags));
	return {
		default: new Proxy(NativeRe2, {
			construct(_target, args: [string, string]) {
				return compileRe2(...args);
			},
		}),
	};
});

const { default: NativeRe2 } = await vi.importActual<{ default: typeof RE2; }>('re2');

describe('testRe2', () => {
	beforeEach(() => {
		compileRe2.mockClear();
	});

	test.each([
		['abc', '', 'ABC'],
		['abc', 'i', 'ABC'],
		['^abc$', 'm', 'xyz\nabc\nxyz'],
		['a.b', 's', 'a\nb'],
		['\\p{L}+', 'u', '日本語'],
		['a/b', '', 'a/b'],
		['', '', ''],
	])('matches a freshly compiled RE2 for source %j and flags %j', (source, flags, text) => {
		const expected = new NativeRe2(source, flags).test(text);
		expect(testRe2(source, flags, text)).toBe(expected);
		expect(testRe2(source, flags, text)).toBe(expected);
		expect(compileRe2).toHaveBeenCalledExactlyOnceWith(source, flags);
	});

	test.each(['g', 'y', 'gy'])('resets lastIndex before and after testing with %s', (flags) => {
		expect(testRe2('stateful', flags, 'stateful')).toBe(true);
		const regex = compileRe2.mock.results[0].value;
		expect(regex.lastIndex).toBe(0);

		regex.lastIndex = 1;
		expect(testRe2('stateful', flags, 'stateful')).toBe(true);
		expect(testRe2('stateful', flags, 'missing')).toBe(false);
		expect(testRe2('stateful', flags, 'stateful')).toBe(true);
		expect(compileRe2).toHaveBeenCalledTimes(1);
	});

	test('keeps the most recently used pattern and recompiles the evicted pattern', () => {
		for (let i = 0; i < 256; i++) {
			testRe2('entry-' + i, '', '');
		}
		testRe2('entry-0', '', '');
		testRe2('entry-256', '', '');

		compileRe2.mockClear();
		expect(testRe2('entry-0', '', 'entry-0')).toBe(true);
		expect(compileRe2).not.toHaveBeenCalled();
		expect(testRe2('entry-1', '', 'entry-1')).toBe(true);
		expect(compileRe2).toHaveBeenCalledExactlyOnceWith('entry-1', '');
	});

	test('caches 1024 characters and bypasses the cache above that limit', () => {
		const source = 'x'.repeat(1024);
		for (let i = 0; i < 2; i++) {
			expect(testRe2(source, '', source)).toBe(true);
			expect(testRe2(source, 'i', source.toUpperCase())).toBe(true);
		}
		expect(compileRe2.mock.calls).toEqual([[source, ''], [source, 'i'], [source, 'i']]);
	});

	test('propagates constructor errors on every attempt', () => {
		expect(() => testRe2('[', '', 'text')).toThrow(SyntaxError);
		expect(() => testRe2('[', '', 'text')).toThrow(SyntaxError);
		expect(compileRe2.mock.calls).toEqual([['[', ''], ['[', '']]);
	});
});

const config = { url: 'https://local.example', mediaProxy: 'https://local.example/proxy' } as Config;

describe('UtilityService', () => {
	const utility = new UtilityService(config, {} as MiMeta);

	test('keeps exact filter matching and space-separated keyword matching', () => {
		expect(utility.isFilterMatches('alpha beta', ['alpha beta'])).toBe(true);
		expect(utility.isFilterMatches('prefix alpha beta', ['alpha beta'])).toBe(false);
		expect(utility.isKeyWordIncluded('beta before alpha', ['alpha beta'])).toBe(true);
		expect(utility.isKeyWordIncluded('alpha alone', ['alpha beta'])).toBe(false);
	});

	test('preserves regex parsing, flags and invalid-pattern handling in both matchers', () => {
		for (const matches of [utility.isFilterMatches, utility.isKeyWordIncluded]) {
			expect(matches('A/B', ['/[/', '/a/b/gi'])).toBe(true);
			expect(matches('A/B', ['/a/b/gi'])).toBe(true);
			expect(matches('A/B', ['/a/b/g'])).toBe(false);
			expect(matches('A/B', ['/[/'])).toBe(false);
			expect(matches('', ['/.*/'])).toBe(false);
		}
	});
});

describe('UrlPreviewService', () => {
	test.each([
		{ name: 'deny regex', deny: ['/[/', '/example\\.com/blocked/gi'], sensitive: [], expected: true },
		{ name: 'deny words', deny: ['example.com Blocked'], sensitive: [], expected: true },
		{ name: 'sensitive regex', deny: ['/[/', '/blocked/g'], sensitive: ['/https:/y'], expected: true },
		{ name: 'sensitive words', deny: [], sensitive: ['example.com Blocked'], expected: true },
		{ name: 'no match', deny: ['/[/', '/blocked/g'], sensitive: ['/[/', 'example.com missing'], expected: false },
	])('sets sensitivity using $name on the summary URL', async ({ deny, sensitive, expected }) => {
		const meta = {
			urlPreviewEnabled: true,
			urlPreviewSummaryProxyUrl: 'https://proxy.example',
			urlPreviewDenyList: deny,
			urlPreviewSensitiveList: sensitive,
		} as MiMeta;
		const getJson = vi.fn().mockResolvedValue({
			url: 'https://example.com/Blocked',
			title: 'Example',
			player: { url: null },
		});
		const logger = { info: vi.fn(), succ: vi.fn(), warn: vi.fn() };
		vi.stubGlobal('_SUMMALY_VERSION_', 'test');
		const service = new UrlPreviewService(
			config,
			meta,
			{ getJson } as unknown as HttpRequestService,
			new UtilityService(config, meta),
			{ getLogger: () => logger } as unknown as LoggerService,
		);
		const request = { query: { url: 'https://redirect.example' } } as FastifyRequest<{ Querystring: { url: string; lang?: string; } }>;
		const reply = { header: vi.fn(), code: vi.fn() } as unknown as FastifyReply;

		try {
			for (let i = 0; i < 2; i++) {
				await expect(service.handle(request, reply)).resolves.toMatchObject({ sensitive: expected });
			}
			expect(getJson).toHaveBeenCalledTimes(1);
			expect(reply.code).not.toHaveBeenCalled();
		} finally {
			service.dispose();
			vi.unstubAllGlobals();
		}
	});
});
