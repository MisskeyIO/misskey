/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const reference = Date.UTC(2030, 0, 1, 12);
const sevenMinutes = 7 * 60_000;
const responseUrl = () => window.location.origin + '/api/meta';

let clock: typeof import('@/utility/relative-time-clock.js');
let wallTime: number;
let monotonicTime: number;

function advance(ms: number) {
	wallTime += ms;
	monotonicTime += ms;
}

function makeResponse(offset: number, options: {
	status?: number;
	redirected?: boolean;
	url?: string;
	date?: string | null;
	headers?: Record<string, string>;
} = {}) {
	const date = options.date === undefined ? new Date(wallTime + offset).toUTCString() : options.date;
	const headers = new Headers(options.headers);
	if (date !== null) headers.set('Date', date);
	const response = new Response(null, { status: options.status ?? 200, headers });
	Object.defineProperties(response, {
		url: { value: options.url ?? responseUrl() },
		redirected: { value: options.redirected ?? false },
	});
	return response;
}

function sample(offset: number, options?: Parameters<typeof makeResponse>[1], duration = 100) {
	const started = clock.readClock();
	advance(duration);
	clock.observeApiPostDate(makeResponse(offset, options), started);
}

beforeEach(async () => {
	vi.resetModules();
	clock = await import('@/utility/relative-time-clock.js');
	wallTime = reference;
	monotonicTime = 0;
	vi.spyOn(Date, 'now').mockImplementation(() => wallTime);
	vi.spyOn(performance, 'now').mockImplementation(() => monotonicTime);
});

afterEach(() => vi.restoreAllMocks());

test.each([sevenMinutes, -sevenMinutes])('confirms an offset of %s ms with two independent responses', (offset) => {
	sample(offset);
	expect(clock.getRelativeTimeOffset()).toBe(0);

	advance(1000);
	sample(offset);
	const confirmed = clock.getRelativeTimeOffset();
	expect(Math.abs(confirmed - offset)).toBeLessThan(1000);

	advance(1500);
	sample(offset);
	expect(clock.getRelativeTimeOffset()).toBe(confirmed);
});

test('does not count concurrent requests or a repeated Date', () => {
	advance(900);
	const first = clock.readClock();
	advance(50);
	const overlapping = clock.readClock();
	advance(40);
	clock.observeApiPostDate(makeResponse(sevenMinutes), first);
	advance(20);
	clock.observeApiPostDate(makeResponse(sevenMinutes), overlapping);
	expect(clock.getRelativeTimeOffset()).toBe(0);

	sample(sevenMinutes, { date: new Date(reference + sevenMinutes).toUTCString() });
	expect(clock.getRelativeTimeOffset()).toBe(0);

	advance(1000);
	sample(sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBeGreaterThan(0);
});

test('requires recently observed offsets to agree', () => {
	sample(sevenMinutes);
	advance(1000);
	sample(-sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBe(0);

	advance(5 * 60_000 + 1000);
	sample(-sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBe(0);

	advance(1000);
	sample(-sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBeLessThan(0);
});

test('keeps ordinary response timing differences uncorrected', () => {
	sample(5000);
	advance(1000);
	sample(5000);
	expect(clock.getRelativeTimeOffset()).toBe(0);
});

test.each([
	['non-success status', { status: 503 }],
	['redirect', { redirected: true }],
	['different origin', { url: 'https://other.example/api/meta' }],
	['missing response URL', { url: '' }],
	['cache age', { headers: { Age: '0' } }],
	['standard cache hit', { headers: { 'Cache-Status': 'edge; hit; ttl=60' } }],
	['CDN cache hit', { headers: { 'CF-Cache-Status': 'HIT' } }],
	['stale cache', { headers: { 'CF-Cache-Status': 'STALE' } }],
	['proxy cache hit', { headers: { 'X-Cache': 'TCP_HIT' } }],
	['missing Date', { date: null }],
	['invalid Date', { date: 'invalid-date' }],
	['a date JavaScript accepts outside HTTP format', { date: '2030-01-01T12:07:01Z' }],
] satisfies [string, Parameters<typeof makeResponse>[1]][])('discards a response with %s', (_reason, options) => {
	sample(sevenMinutes);
	advance(1000);
	sample(sevenMinutes, options);
	expect(clock.getRelativeTimeOffset()).toBe(0);
});

test('discards a slow response and a response whose clock changed in flight', () => {
	sample(sevenMinutes);
	advance(1000);
	sample(sevenMinutes, undefined, 1001);
	expect(clock.getRelativeTimeOffset()).toBe(0);

	const started = clock.readClock();
	advance(100);
	wallTime += sevenMinutes;
	clock.observeApiPostDate(makeResponse(sevenMinutes), started);
	advance(1000);
	sample(sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBe(0);
});

test('forgets a confirmed offset and a pending sample when the device clock goes backwards', () => {
	sample(-sevenMinutes);
	advance(1000);
	sample(-sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBeLessThan(0);

	advance(1000);
	sample(sevenMinutes);
	wallTime -= sevenMinutes;
	clock.checkRelativeTimeClock(wallTime);
	expect(clock.getRelativeTimeOffset()).toBe(0);

	advance(1000);
	sample(sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBe(0);
	advance(1000);
	sample(sevenMinutes);
	expect(clock.getRelativeTimeOffset()).toBeGreaterThan(0);
});

test('clears a correction after independent responses agree with the device clock', () => {
	sample(sevenMinutes);
	advance(1000);
	sample(sevenMinutes);
	const confirmed = clock.getRelativeTimeOffset();

	advance(1000);
	sample(0);
	expect(clock.getRelativeTimeOffset()).toBe(confirmed);

	advance(1000);
	sample(0);
	expect(clock.getRelativeTimeOffset()).toBe(0);
});
