/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { defineComponent, h, KeepAlive, nextTick, ref } from 'vue';
import {
	advertiserHints,
	recordAdvertiserDisplay,
	resetManagedAdHistoryForTest,
	withAdvertiserHistoryLock,
} from '@/utility/managed-ad-history.js';
import {
	fetchManagedAd,
	fetchManagedAdList,
	isMkAdSelf,
	parseManagedAdListResponse,
	parseServe,
	resetManagedAdStateForTest,
	sendImpressionBeacon,
	shouldBypassManagedAd,
	toSpecifyAd,
} from '@/composables/use-managed-ad.js';

const SITE = 'https://misskey.io';
const TOKEN = 'A'.repeat(64);
const ORG_KEY = 'o000000000001';
const IMAGE_URL = `https://media.misskeyusercontent.jp/mc/v1/${'a'.repeat(64)}.webp`;
const CLICK_URL = `${SITE}/_p/v1/c?t=${TOKEN}`;

const VALID_AD = {
	id: 'm0123456789abcdef',
	advertiserKey: ORG_KEY,
	place: 'horizontal-big',
	imageUrl: IMAGE_URL,
	clickUrl: CLICK_URL,
	impToken: TOKEN,
	width: 1200,
	height: 500,
	blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
	alt: '創作応援バナー',
	isSensitive: false,
	poolBadge: 'creator_support',
} as const;

const VALID_MANAGED = {
	v: 1,
	mode: 'managed',
	retryAfterSec: 0,
	ttlSec: 300,
	ad: VALID_AD,
} as const;

const VALID_LIST_AD = {
	id: VALID_AD.id,
	place: VALID_AD.place,
	imageUrl: IMAGE_URL,
	width: 1200,
	height: 500,
	blurhash: VALID_AD.blurhash,
	alt: VALID_AD.alt,
	url: 'https://advertiser.example/campaign?ref=misskey#details',
	isSensitive: false,
	poolBadge: 'creator_support',
} as const;

const VALID_LIST = { v: 1, ads: [VALID_LIST_AD] };

const hostState = vi.hoisted(() => ({
	origin: 'https://misskey.io',
	account: { id: 'me', policies: { canHideAds: false } } as { id: string; policies: { canHideAds: boolean } } | null,
	preferences: {
		forceShowAds: false,
		displayOfSensitiveAds: 'hidden' as 'hidden' | 'always' | 'filtered',
		highlightSensitiveMedia: true,
	},
	mutedAds: [] as string[],
	instanceAds: [
		{
			id: 'legacy-ad-1',
			url: 'https://misskey.io/about',
			place: 'horizontal-big' as const,
			ratio: 1,
			imageUrl: 'https://media.misskeyusercontent.jp/legacy.webp',
			imageBlurhash: null as string | null,
			dayOfWeek: 0,
			isSensitive: false,
		},
	],
	usageReport: vi.fn(),
	osSuccess: vi.fn(),
	sensitiveConsent: true as boolean | null,
	requestConsent: vi.fn().mockResolvedValue(true),
}));

vi.mock('@@/js/config.js', () => ({
	get url() { return hostState.origin; },
	host: 'misskey.io',
}));
vi.mock('@@/js/scroll.js', () => ({
	getScrollContainer: () => null,
}));
vi.mock('@/instance.js', () => ({
	instance: {
		get ads() { return hostState.instanceAds; },
	},
}));
vi.mock('@/i.js', () => ({
	get $i() { return hostState.account; },
}));
vi.mock('@/preferences.js', async () => {
	const { reactive, toRefs } = await import('vue');
	hostState.preferences = reactive(hostState.preferences);
	return { prefer: { s: hostState.preferences, r: toRefs(hostState.preferences) } };
});
vi.mock('@/store.js', () => ({
	store: {
		s: {
			get mutedAds() { return hostState.mutedAds; },
		},
		push: (key: string, value: string) => {
			if (key === 'mutedAds') hostState.mutedAds.push(value);
		},
	},
}));
vi.mock('@/os.js', () => ({
	success: () => hostState.osSuccess(),
}));
vi.mock('@/utility/usage-report.js', () => ({
	usageReport: (data: unknown) => hostState.usageReport(data),
}));
vi.mock('@/utility/sensitive-content-consent.js', async () => {
	const { ref } = await import('vue');
	const consentRef = ref<boolean | null>(true);
	Object.defineProperty(hostState, 'sensitiveConsent', {
		get: () => consentRef.value,
		set: (v: boolean | null) => { consentRef.value = v; },
	});
	return {
		sensitiveContentConsent: consentRef,
		requestSensitiveContentConsent: () => hostState.requestConsent(),
	};
});
vi.mock('@/components/MkButton.vue', () => ({
	default: defineComponent({
		setup(_props, { slots, attrs }) {
			return () => h('button', { type: 'button', ...attrs }, slots.default?.());
		},
	}),
}));

import MkAd from '@/components/global/MkAd.vue';
import AdsPage from '@/pages/ads.vue';
import { i18n } from '@/i18n.js';

interface MockIOInstance {
	callback: IntersectionObserverCallback;
	options?: IntersectionObserverInit;
	elements: Set<Element>;
	trigger: (target: Element, ...intersections: boolean[]) => void;
	disconnect: ReturnType<typeof vi.fn>;
}

function installControllableIO() {
	const instances: MockIOInstance[] = [];
	class ControllableIO {
		callback: IntersectionObserverCallback;
		options?: IntersectionObserverInit;
		elements = new Set<Element>();
		disconnect = vi.fn(() => { this.elements.clear(); });
		observe = vi.fn((el: Element) => { this.elements.add(el); });
		unobserve = vi.fn((el: Element) => { this.elements.delete(el); });
		takeRecords = vi.fn(() => []);
		constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
			this.callback = callback;
			this.options = options;
			instances.push(this);
		}
		trigger(target: Element, ...intersections: boolean[]) {
			this.callback(
				intersections.map(isIntersecting => ({ target, isIntersecting } as IntersectionObserverEntry)),
				this as unknown as IntersectionObserver,
			);
		}
	}
	vi.stubGlobal('IntersectionObserver', ControllableIO);
	return instances;
}

function makeJsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
}

const originalFetch = globalThis.fetch;
const originalNavigator = globalThis.navigator;
const originalLocation = globalThis.location;
const originalIO = globalThis.IntersectionObserver;
const legacyAd = hostState.instanceAds[0];

function installMemoryLocalStorage() {
	const store = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => { store.set(key, value); },
		removeItem: (key: string) => { store.delete(key); },
		clear: () => { store.clear(); },
	});
}

beforeEach(() => {
	installMemoryLocalStorage();
	resetManagedAdStateForTest();
	resetManagedAdHistoryForTest();
	hostState.origin = SITE;
	vi.stubGlobal('location', new URL(SITE));
	hostState.account = { id: 'me', policies: { canHideAds: false } };
	hostState.preferences.forceShowAds = false;
	hostState.preferences.displayOfSensitiveAds = 'hidden';
	hostState.mutedAds.length = 0;
	hostState.instanceAds.splice(0, hostState.instanceAds.length, legacyAd);
	hostState.sensitiveConsent = true;
	hostState.usageReport.mockClear();
	hostState.osSuccess.mockClear();
	hostState.requestConsent.mockReset().mockResolvedValue(true);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.stubGlobal('fetch', originalFetch);
	vi.stubGlobal('navigator', originalNavigator);
	vi.stubGlobal('location', originalLocation);
	vi.stubGlobal('IntersectionObserver', originalIO);
});

describe('managed-ad contract & validator', () => {
	test('accepts valid managed and fallback responses and freezes view', () => {
		const parsed = parseServe(VALID_MANAGED);
		expect(parsed).toMatchObject({
			mode: 'managed',
			ttlSec: 300,
			impToken: TOKEN,
			view: {
				id: VALID_AD.id,
				advertiserKey: ORG_KEY,
				url: CLICK_URL,
				imageUrl: IMAGE_URL,
				ratio: 1,
				dayOfWeek: 0,
				alt: '創作応援バナー',
				poolBadge: 'creator_support',
			},
		});
		if (parsed?.mode !== 'managed') throw new Error('expected managed');
		expect(Object.isFrozen(parsed.view)).toBe(true);
		expect(parseServe({ v: 1, mode: 'fallback', retryAfterSec: 60 })).toEqual({
			mode: 'fallback',
			retryAfterSec: 60,
		});
	});

	test('rejects unknown keys and unsafe/non-canonical URLs', () => {
		expect(parseServe({ ...VALID_MANAGED, extra: 1 })).toBeNull();
		expect(parseServe({ v: 1, mode: 'fallback', retryAfterSec: 0, extra: 1 })).toBeNull();
		expect(parseServe({ ...VALID_MANAGED, ad: { ...VALID_AD, extra: true } })).toBeNull();

		const badClickUrls = [
			'javascript:alert(1)',
			`https://evil.example/_p/v1/c?t=${TOKEN}`,
			`http://misskey.io/_p/v1/c?t=${TOKEN}`,
			`https://misskey.io:443/_p/v1/c?t=${TOKEN}`,
			`https://user@misskey.io/_p/v1/c?t=${TOKEN}`,
			`${CLICK_URL}#frag`,
			`${CLICK_URL}&extra=1`,
			`${CLICK_URL}\n`,
			`https://misskey.io/_p/v1/../c?t=${TOKEN}`,
		];
		for (const clickUrl of badClickUrls) {
			expect(parseServe({ ...VALID_MANAGED, ad: { ...VALID_AD, clickUrl } })).toBeNull();
		}

		const badImageUrls = [
			'data:image/svg+xml,<svg/>',
			`https://media.misskeyusercontent.jp.evil.test/mc/v1/${'a'.repeat(64)}.webp`,
			`https://media.misskeyusercontent.jp/mc/v1/${'a'.repeat(64)}.svg`,
			`https://media.misskeyusercontent.jp/mc/v1/${'a'.repeat(63)}.webp`,
			`${IMAGE_URL}?x=1`,
			`${IMAGE_URL}#x`,
		];
		for (const imageUrl of badImageUrls) {
			expect(parseServe({ ...VALID_MANAGED, ad: { ...VALID_AD, imageUrl } })).toBeNull();
		}
	});

	test('fetchManagedAd sends strict options, trims URL to <=2048 bytes, and enforces timeout/body cap', async () => {
		const fetcher = vi.fn<typeof globalThis.fetch>(async () => makeJsonResponse(VALID_MANAGED));
		const result = await fetchManagedAd(
			{
				places: ['unknown', 'horizontal-big', 'horizontal-big'],
				mutedIds: ['invalid', 'm1123456789abcdef', 'm1123456789abcdef'],
				seenIds: [VALID_AD.id],
				excludedOrgs: ['o000000000002'],
				recentOrgs: ['o000000000003:6'],
				excludeSensitive: true,
			},
			undefined,
			fetcher,
		);
		expect(result?.mode).toBe('managed');
		expect(fetcher).toHaveBeenCalledWith(
			`${SITE}/_p/v1/s?v=1&p=horizontal-big&exclude=m1123456789abcdef&seen=${VALID_AD.id}&eo=o000000000002&ro=o000000000003%3A6&ns=1`,
			expect.objectContaining({
				mode: 'same-origin',
				credentials: 'omit',
				cache: 'no-store',
				redirect: 'error',
				headers: { Accept: 'application/json' },
			}),
		);

		// 2048 bytes cap check with maximal lists
		const longFetcher = vi.fn<typeof globalThis.fetch>(async () => makeJsonResponse({ v: 1, mode: 'fallback', retryAfterSec: 0 }));
		await fetchManagedAd(
			{
				places: ['square', 'horizontal', 'horizontal-big', 'vertical'],
				mutedIds: Array.from({ length: 32 }, (_, i) => `m${String(i).padStart(16, '0')}`),
				seenIds: Array.from({ length: 8 }, (_, i) => `m${String(i + 100).padStart(16, '0')}`),
				excludedOrgs: Array.from({ length: 32 }, (_, i) => `o${String(i).padStart(12, '0')}`),
				recentOrgs: Array.from({ length: 32 }, (_, i) => `o${String(i + 100).padStart(12, '0')}:15`),
				excludeSensitive: true,
			},
			undefined,
			longFetcher,
		);
		const calledUrl = String(longFetcher.mock.calls[0]?.[0] ?? '');
		expect(new TextEncoder().encode(calledUrl).length).toBeLessThanOrEqual(2048);

		// Oversized response body (>8192 bytes) is rejected
		const huge = new Response(' '.repeat(9000), { status: 200 });
		expect(await fetchManagedAd({ places: ['square'] }, undefined, async () => huge)).toBeNull();

		// Timeout (1500ms)
		vi.useFakeTimers();
		const never = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
		const pending = fetchManagedAd({ places: ['square'] }, undefined, never);
		await vi.advanceTimersByTimeAsync(1500);
		expect(await pending).toBeNull();
		expect(never.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
	});

	test('sendImpressionBeacon uses sendBeacon first and falls back to keepalive fetch', () => {
		const sendBeacon = vi.fn(() => true);
		const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal('navigator', { sendBeacon });
		vi.stubGlobal('fetch', fetchSpy);

		sendImpressionBeacon({ v: 1, t: TOKEN, d: 0, w: 600, h: 250 });
		expect(sendBeacon).toHaveBeenCalledTimes(1);
		expect(sendBeacon).toHaveBeenCalledWith(
			`${SITE}/_p/v1/e`,
			JSON.stringify({ v: 1, t: TOKEN, d: 0, w: 600, h: 250 }),
		);
		expect(fetchSpy).not.toHaveBeenCalled();

		sendBeacon.mockReturnValueOnce(false);
		sendImpressionBeacon({ v: 1, t: TOKEN, d: 0, w: 600, h: 250 });
		expect(fetchSpy).toHaveBeenCalledWith(
			`${SITE}/_p/v1/e`,
			expect.objectContaining({
				method: 'POST',
				keepalive: true,
				credentials: 'omit',
				headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
			}),
		);
	});

	test('ignores synchronous and asynchronous beacon fetch failures', async () => {
		vi.stubGlobal('navigator', {});
		const fetchSpy = vi.fn<typeof globalThis.fetch>()
			.mockImplementationOnce(() => { throw new Error('sync'); })
			.mockRejectedValueOnce(new Error('async'));
		vi.stubGlobal('fetch', fetchSpy);
		const event = { v: 1, t: TOKEN } as const;

		expect(() => sendImpressionBeacon(event)).not.toThrow();
		sendImpressionBeacon(event);
		await Promise.resolve();
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	test('helper guards enforce legacy origin and managed delivery policy', () => {
		expect(isMkAdSelf({ url: CLICK_URL }, SITE, true)).toBe(false);
		const origin = 'https://instance.example.test';
		expect(isMkAdSelf({ url: `${origin}/ad-landing` }, origin, false)).toBe(true);
		expect(isMkAdSelf({ url: `${origin}.example.test/ad-landing` }, origin, false)).toBe(false);
		expect(isMkAdSelf({ url: 'http://[' }, origin, false)).toBe(false);
		expect(shouldBypassManagedAd({ forceShowAds: false, canHideAds: true })).toBe(true);
		expect(shouldBypassManagedAd({ forceShowAds: true, canHideAds: true })).toBe(false);
		expect(shouldBypassManagedAd({ specify: VALID_AD, forceShowAds: true, canHideAds: false })).toBe(true);
	});
});

describe('managed-ad list', () => {
	test('parses list ads and maps the image hash for MkAd', () => {
		const secondAd = { ...VALID_LIST_AD, id: 'm1123456789abcdef', blurhash: null, poolBadge: null, isSensitive: true };
		const items = parseManagedAdListResponse({ v: 1, ads: [VALID_LIST_AD, secondAd] });
		expect(items).toEqual([VALID_LIST_AD, secondAd]);
		expect(items.map(toSpecifyAd)).toMatchObject([{
			id: VALID_LIST_AD.id,
			place: VALID_LIST_AD.place,
			imageUrl: IMAGE_URL,
			imageBlurhash: VALID_LIST_AD.blurhash,
			url: VALID_LIST_AD.url,
			isSensitive: false,
			ratio: 1,
			dayOfWeek: 0,
		}, {
			id: secondAd.id,
			place: VALID_LIST_AD.place,
			imageUrl: IMAGE_URL,
			imageBlurhash: null,
			url: VALID_LIST_AD.url,
			isSensitive: true,
			ratio: 1,
			dayOfWeek: 0,
		}]);
	});

	test.each([
		{ id: 'invalid' },
		{ place: 'unknown' },
		{ imageUrl: IMAGE_URL.replace('media.misskeyusercontent.jp', 'evil.example') },
		{ width: 0 },
		{ height: 4097 },
		{ width: 1.5 },
		{ blurhash: '???' },
		{ blurhash: undefined },
		{ alt: 'a'.repeat(201) },
		{ alt: null },
		{ url: 'javascript:alert(1)' },
		{ url: 'http://advertiser.example/' },
		{ url: 'https://user:pass@advertiser.example/' },
		{ url: 'https://' },
		{ url: `https://advertiser.example/${'a'.repeat(2048)}` },
		{ isSensitive: 'false' },
		{ poolBadge: 'unknown' },
		{ unexpected: true },
	])('skips an invalid item (%o) while retaining valid items', (fields) => {
		expect(parseManagedAdListResponse({
			v: 1,
			ads: [{ ...VALID_LIST_AD, ...fields }, null, VALID_LIST_AD],
		})).toEqual([VALID_LIST_AD]);
	});

	test('rejects malformed envelopes and unknown envelope keys', () => {
		expect(parseManagedAdListResponse(null)).toEqual([]);
		expect(parseManagedAdListResponse('{"v":1,"ads":[')).toEqual([]);
		expect(parseManagedAdListResponse({ v: 2, ads: VALID_LIST.ads })).toEqual([]);
		expect(parseManagedAdListResponse({ v: 1, ads: VALID_LIST_AD })).toEqual([]);
		expect(parseManagedAdListResponse({ ...VALID_LIST, extra: true })).toEqual([]);
	});

	test('fetches the same-origin list without credentials', async () => {
		const fetcher = vi.fn(async () => makeJsonResponse(VALID_LIST));
		vi.stubGlobal('fetch', fetcher);

		await expect(fetchManagedAdList()).resolves.toEqual(VALID_LIST.ads);
		expect(fetcher).toHaveBeenCalledExactlyOnceWith('/_p/v1/list', expect.objectContaining({
			mode: 'same-origin',
			credentials: 'omit',
			redirect: 'error',
		}));
	});

	test('returns an empty list for non-200, network failure, and malformed JSON', async () => {
		const fetcher = vi.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(makeJsonResponse(VALID_LIST, 201))
			.mockRejectedValueOnce(new TypeError('network failure'))
			.mockResolvedValueOnce(new Response('{"v":1,"ads":['));
		vi.stubGlobal('fetch', fetcher);

		await expect(fetchManagedAdList()).resolves.toEqual([]);
		await expect(fetchManagedAdList()).resolves.toEqual([]);
		await expect(fetchManagedAdList()).resolves.toEqual([]);
	});

	test('skips already aborted requests and cancels in-flight requests', async () => {
		const fetcher = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
		vi.stubGlobal('fetch', fetcher);
		const controller = new AbortController();

		const pending = fetchManagedAdList(controller.signal);
		controller.abort();
		await expect(pending).resolves.toEqual([]);
		expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

		await expect(fetchManagedAdList(controller.signal)).resolves.toEqual([]);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});

	test('times out while reading the response body', async () => {
		vi.useFakeTimers();
		const body = new ReadableStream<Uint8Array>();
		const fetcher = vi.fn<typeof globalThis.fetch>(async () => new Response(body));
		vi.stubGlobal('fetch', fetcher);

		const pending = fetchManagedAdList();
		await vi.advanceTimersByTimeAsync(1500);
		await expect(pending).resolves.toEqual([]);
		expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
	});
});

describe('ads page', () => {
	const global = {
		components: {
			MkAd,
			MkResult: defineComponent({
				props: ['type'],
				setup: (props) => () => h('div', { 'data-result': props.type }),
			}),
			PageWithHeader: defineComponent({
				setup: (_, { slots }) => () => h('div', slots.default?.()),
			}),
		},
	};

	test.each([
		['external', VALID_LIST_AD.url, VALID_LIST_AD.alt],
		['same-origin', `${SITE}/ad-landing?campaign=test#details`, VALID_LIST_AD.alt],
		['empty alt', VALID_LIST_AD.url, ''],
		['whitespace alt', VALID_LIST_AD.url, '  '],
	])('shows legacy ads during loading, then deduplicates and renders the managed list ad (%s)', async (_case, url, alt) => {
		const pending = Promise.withResolvers<Response>();
		const fetcher = vi.fn<typeof globalThis.fetch>(() => pending.promise);
		const sendBeacon = vi.fn();
		vi.stubGlobal('fetch', fetcher);
		vi.stubGlobal('navigator', { sendBeacon });
		hostState.instanceAds.push({ ...legacyAd, id: VALID_LIST_AD.id });

		const { getAllByRole } = render(AdsPage, { global });
		expect(getAllByRole('link', { name: i18n.ts.ads }).map(link => link.getAttribute('href'))).toEqual([legacyAd.url, legacyAd.url]);
		hostState.usageReport.mockClear();

		const listAd = { ...VALID_LIST_AD, url, alt };
		pending.resolve(makeJsonResponse({ v: 1, ads: [listAd, listAd] }));
		await waitFor(() => {
			const links = getAllByRole('link');
			expect(links).toHaveLength(2);
			expect(getAllByRole('link', { name: alt.trim() || i18n.ts.ads })).toContain(links[0]);
			expect(links[0].getAttribute('href')).toBe(url);
			expect(links[0].getAttribute('target')).toBe('_blank');
			expect(links[0].getAttribute('rel')).toBe('nofollow noopener');
			expect(links[0].querySelector('img')?.alt).toBe(alt);
			expect(links[1].getAttribute('href')).toBe(legacyAd.url);
			expect(links[1].getAttribute('target')).toBeNull();
		});
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(sendBeacon).not.toHaveBeenCalled();
		expect(hostState.usageReport).not.toHaveBeenCalled();
	});

	test('renders the empty state after an empty response', async () => {
		hostState.instanceAds.length = 0;
		vi.stubGlobal('fetch', vi.fn(async () => makeJsonResponse({ v: 1, ads: [] })));

		const { container } = render(AdsPage, { global });
		expect(container.querySelector('[data-result]')).toBeNull();
		await waitFor(() => expect(container.querySelector('[data-result="empty"]')).toBeTruthy());
	});

	test('aborts the list request on unmount', () => {
		const fetcher = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
		vi.stubGlobal('fetch', fetcher);

		const { unmount } = render(AdsPage, { global });
		const signal = fetcher.mock.calls[0]?.[1]?.signal;
		expect(signal?.aborted).toBe(false);
		unmount();
		expect(signal?.aborted).toBe(true);
	});
});

describe('managed-ad-history', () => {
	const NOW = Date.UTC(2026, 11, 1);
	const MINUTE = 60_000;
	const org = (n: number) => `o${String(n).padStart(12, '0')}`;
	const adId = (n: number) => `m${String(n).padStart(16, '0')}`;

	test('computes bounded 15m + recency penalties and preserves most recent across >32 orgs', () => {
		expect(advertiserHints(NOW)).toEqual({ excluded: [], recent: [] });
		expect(recordAdvertiserDisplay(org(1), adId(1), NOW)).toBe(true);
		expect(advertiserHints(NOW + MINUTE)).toEqual({
			excluded: [],
			recent: [`${org(1)}:6`],
		});
		for (let i = 1; i <= 33; i++) {
			recordAdvertiserDisplay(org(i), adId(i), NOW + i * 1000);
		}
		recordAdvertiserDisplay(org(1), adId(99), NOW + 40_000);
		const hints = advertiserHints(NOW + 50_000);
		expect(hints.recent).toHaveLength(32);
		expect(hints.recent[0]).toBe(`${org(1)}:6`);
		expect(hints.recent[1]).toBe(`${org(33)}:5`);
	});

	test('hard-excludes explicitly muted ads and org keys and serializes via Web Locks', async () => {
		recordAdvertiserDisplay(org(1), adId(1), NOW);
		expect(advertiserHints(NOW + MINUTE, [adId(1)]).excluded).toContain(org(1));
		expect(advertiserHints(NOW + MINUTE, [], [org(2)]).excluded).toContain(org(2));
		expect(recordAdvertiserDisplay(org(1), adId(2), NOW + MINUTE, [adId(1)])).toBe(false);

		let tail = Promise.resolve<unknown>(undefined);
		const request = vi.fn((_key: string, action: () => unknown) => {
			const next = tail.then(action);
			tail = next;
			return next;
		});
		vi.stubGlobal('navigator', { locks: { request } });
		await Promise.all([
			withAdvertiserHistoryLock(() => recordAdvertiserDisplay(org(3), adId(3), NOW)),
			withAdvertiserHistoryLock(() => recordAdvertiserDisplay(org(3), adId(4), NOW)),
		]);
		expect(request).toHaveBeenCalledTimes(2);
	});
	test('retries without a Web Lock only when the callback never ran', async () => {
		const error = new Error('unavailable');
		const request = vi.fn()
			.mockImplementationOnce(() => { throw error; })
			.mockRejectedValueOnce(error)
			.mockImplementationOnce(async (_name, callback) => callback());
		vi.stubGlobal('navigator', { locks: { request } });
		const action = vi.fn(() => true);

		await expect(withAdvertiserHistoryLock(action)).resolves.toBe(true);
		await expect(withAdvertiserHistoryLock(action)).resolves.toBe(true);
		action.mockImplementationOnce(() => { throw error; });
		await expect(withAdvertiserHistoryLock(action)).rejects.toThrow(error);
		expect(action).toHaveBeenCalledTimes(3);
	});
});

describe('MkAd.vue integration', () => {
	beforeEach(() => {
		// Keep images loading until each test supplies the result and dispatches load.
		vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(false);
	});

	function expectHiddenImage(container: Element) {
		const image = container.querySelector('img');
		assert(image);
		expect(image.getAttribute('src')).toBeNull();
		expect(image.style.display).toBe('none');
	}

	test('renders managed ad as plain <a> with alt, fires single impression beacon, and skips legacy usageReport', async () => {
		const ios = installControllableIO();
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { sendBeacon });
		const fetchSpy = vi.fn(async () => makeJsonResponse(VALID_MANAGED));
		vi.stubGlobal('fetch', fetchSpy);

		const { container, getByRole } = render(MkAd, {
			props: { preferForms: ['horizontal', 'horizontal-big'] },
		});

		// Pending placeholder reserves space before intersection
		const placeholder = container.querySelector<HTMLElement>('[aria-hidden="true"]');
		assert(placeholder);
		expect(placeholder.style.aspectRatio).toBe('600 / 80');
		expect(fetchSpy).not.toHaveBeenCalled();

		// Enter proximity
		expect(ios.length).toBeGreaterThanOrEqual(1);
		ios[0].trigger(placeholder, true);

		const anchor = await waitFor(() => getByRole('link', { name: VALID_AD.alt }));
		expect(anchor.getAttribute('href')).toBe(CLICK_URL);
		expect(anchor.getAttribute('target')).toBe('_blank');
		expect(anchor.getAttribute('rel')).toBe('nofollow noopener');
		anchor.addEventListener('click', event => event.preventDefault(), { once: true });
		await fireEvent.click(anchor);

		const img = container.querySelector('img') as HTMLImageElement;
		expect(img).toBeTruthy();
		expect(img.getAttribute('alt')).toBe('創作応援バナー');
		Object.defineProperty(img, 'complete', { value: true, configurable: true });
		Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
		img.dispatchEvent(new Event('load'));
		await nextTick();

		// Trigger viewable intersection
		const viewIO = ios.find(io => io.elements.has(img));
		expect(viewIO).toBeTruthy();
		viewIO!.trigger(img, true);

		await waitFor(() => {
			expect(sendBeacon).toHaveBeenCalledTimes(1);
		});
		expect(hostState.usageReport).not.toHaveBeenCalled();
	});

	test('falls back to a same-tab legacy link and reports a legacy view when /_p/v1/s returns fallback', async () => {
		const ios = installControllableIO();
		const fetchSpy = vi.fn(async () => makeJsonResponse({ v: 1, mode: 'fallback', retryAfterSec: 0 }));
		vi.stubGlobal('fetch', fetchSpy);

		const { container } = render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
		});

		const placeholder = container.querySelector('[aria-hidden="true"]');
		ios[0].trigger(placeholder!, true);

		await waitFor(() => {
			const anchor = container.querySelector('a');
			expect(anchor?.getAttribute('href')).toBe(legacyAd.url);
			expect(anchor?.getAttribute('target')).toBeNull();
			expect(anchor?.getAttribute('rel')).toBeNull();
		});
		expect(hostState.usageReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			e: 'a',
			i: 'legacy-ad-1',
			a: 'v',
		}));
	});

	test.each([
		['404', () => Promise.resolve(new Response('Not found', { status: 404 }))],
		['HTML', () => Promise.resolve(new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } }))],
		['5xx', () => Promise.resolve(new Response('Unavailable', { status: 503 }))],
		['network error', () => Promise.reject(new TypeError('offline'))],
	] as const)('uses legacy ads on %s from the edge', async (_case, fetcher) => {
		const ios = installControllableIO();
		vi.stubGlobal('fetch', vi.fn(fetcher));
		const { container } = render(MkAd);

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);

		await waitFor(() => expect(container.querySelector('a')?.getAttribute('href')).toBe(legacyAd.url));
		expect(hostState.usageReport).toHaveBeenCalledTimes(1);
	});

	test('uses legacy ads immediately at a different browser origin even with a canonical misskey.io URL', () => {
		vi.stubGlobal('location', new URL('https://misskey.example'));
		const ios = installControllableIO();
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		const { container } = render(MkAd);

		expect(container.querySelector('a')?.getAttribute('href')).toBe(legacyAd.url);
		expect(ios).toHaveLength(0);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(hostState.usageReport).toHaveBeenCalledTimes(1);
	});

	test('falls back when advertiser history locks delay the serve request', async () => {
		vi.useFakeTimers();
		const ios = installControllableIO();
		const request = vi.fn((_name: string, { signal }: LockOptions) => new Promise((_resolve, reject) => {
			signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
		}));
		vi.stubGlobal('navigator', { locks: { request } });
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		const { container } = render(MkAd);

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await vi.advanceTimersByTimeAsync(1500);

		expect(request.mock.calls[0][1].signal?.aborted).toBe(true);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(container.querySelector('a')?.getAttribute('href')).toBe(legacyAd.url);
	});

	test('falls back when an in-flight serve request times out', async () => {
		vi.useFakeTimers();
		const ios = installControllableIO();
		const fetchSpy = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
		vi.stubGlobal('fetch', fetchSpy);
		const { container } = render(MkAd);

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await vi.advanceTimersByTimeAsync(1500);

		expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(container.querySelector('a')?.getAttribute('href')).toBe(legacyAd.url);
	});

	test('replaces the expired ad with legacy when retryAfterSec prevents refresh', async () => {
		vi.useFakeTimers();
		const ios = installControllableIO();
		const fetchSpy = vi.fn(async () => makeJsonResponse({ ...VALID_MANAGED, ttlSec: 30, retryAfterSec: 60 }));
		vi.stubGlobal('fetch', fetchSpy);
		const { container } = render(MkAd);

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await vi.advanceTimersByTimeAsync(25_000);
		const slot = container.firstElementChild!;
		const proximity = ios.find(io => io.elements.has(slot))!;
		proximity.trigger(slot, false);
		proximity.trigger(slot, true);
		await nextTick();

		expect(container.querySelector('a')?.getAttribute('href')).toBe(legacyAd.url);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(hostState.usageReport).toHaveBeenCalledTimes(1);
	});

	test('tracks the replacement image once its latest intersection is visible', async () => {
		vi.useFakeTimers();
		const ios = installControllableIO();
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { sendBeacon });
		const imageUrl = IMAGE_URL.replace('a'.repeat(64), 'b'.repeat(64));
		const fetchSpy = vi.fn()
			.mockResolvedValueOnce(makeJsonResponse({ ...VALID_MANAGED, ttlSec: 30 }))
			.mockResolvedValueOnce(makeJsonResponse({
				...VALID_MANAGED,
				ad: { ...VALID_AD, id: 'm1123456789abcdef', imageUrl },
			}));
		vi.stubGlobal('fetch', fetchSpy);
		const { container } = render(MkAd);

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await vi.advanceTimersByTimeAsync(25_000);
		const img = container.querySelector('img')!;
		Object.defineProperty(img, 'currentSrc', { value: IMAGE_URL, configurable: true });
		const slot = container.firstElementChild!;
		const proximity = ios.find(io => io.elements.has(slot))!;
		proximity.trigger(slot, false);
		proximity.trigger(slot, true);
		await vi.advanceTimersByTimeAsync(0);

		expect(container.querySelector('img')).toBe(img);
		expect(img.src).toBe(imageUrl);
		Object.defineProperty(img, 'currentSrc', { value: imageUrl, configurable: true });
		Object.defineProperty(img, 'complete', { value: true, configurable: true });
		Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
		img.dispatchEvent(new Event('load'));
		const viewIO = ios.find(io => io.elements.has(img))!;
		viewIO.trigger(img, true, false);
		await vi.advanceTimersByTimeAsync(0);
		expect(sendBeacon).not.toHaveBeenCalled();

		viewIO.trigger(img, true);
		await vi.advanceTimersByTimeAsync(0);
		expect(sendBeacon).toHaveBeenCalledTimes(1);
		expect(viewIO.disconnect).toHaveBeenCalled();
	});

	test('aborts on KeepAlive deactivation and removes shared activity listeners until reactivation', async () => {
		const ios = installControllableIO();
		const addListener = vi.spyOn(document, 'addEventListener');
		const removeListener = vi.spyOn(document, 'removeEventListener');
		const fetchSpy = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
		vi.stubGlobal('fetch', fetchSpy);
		const show = ref(true);
		const wrapper = defineComponent({
			setup: () => () => h(KeepAlive, null, () => show.value ? h(MkAd) : null),
		});
		const { container, unmount } = render(wrapper);
		const slot = container.querySelector('[aria-hidden="true"]')!;
		const listener = addListener.mock.calls.find(([event]) => event === 'pointerdown')?.[1];
		expect(listener).toBeDefined();

		ios[0].trigger(slot, true);
		await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
		show.value = false;
		await nextTick();

		expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(removeListener).toHaveBeenCalledWith('pointerdown', listener, true);

		show.value = true;
		await nextTick();
		expect(ios.at(-1)?.elements.has(slot)).toBe(true);
		expect(addListener.mock.calls.filter(([event]) => event === 'pointerdown')).toHaveLength(2);

		unmount();
		expect(ios.at(-1)?.disconnect).toHaveBeenCalled();
		expect(removeListener.mock.calls.filter(([event]) => event === 'pointerdown')).toHaveLength(2);
	});

	test('cancels pending impression and session activity locks on unmount', async () => {
		const ios = installControllableIO();
		const pending: AbortSignal[] = [];
		const request = vi.fn((_name: string, { signal }: LockOptions, _action: () => unknown) => {
			pending.push(signal!);
			return new Promise((_resolve, reject) => {
				signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
			});
		}).mockImplementationOnce(async (_name, _options, action) => action());
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { locks: { request }, sendBeacon });
		vi.stubGlobal('fetch', vi.fn(async () => makeJsonResponse(VALID_MANAGED)));
		const { container, unmount } = render(MkAd);

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await waitFor(() => expect(container.querySelector('img')).toBeTruthy());
		const img = container.querySelector('img')!;
		Object.defineProperty(img, 'complete', { value: true, configurable: true });
		Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
		img.dispatchEvent(new Event('load'));

		const viewIO = ios.find(io => io.elements.has(img))!;
		viewIO.trigger(img, true);
		document.dispatchEvent(new Event('pointerdown'));
		expect(pending).toHaveLength(2);
		unmount();

		expect(pending.every(signal => signal.aborted)).toBe(true);
		expect(viewIO.disconnect).toHaveBeenCalled();
		expect(sendBeacon).not.toHaveBeenCalled();
	});

	test('uses the latest hide policy while serve is in flight', async () => {
		const ios = installControllableIO();
		const fetchSpy = vi.fn<typeof globalThis.fetch>(() => new Promise(() => {}));
		vi.stubGlobal('fetch', fetchSpy);
		hostState.account = { id: 'me', policies: { canHideAds: true } };
		hostState.preferences.forceShowAds = true;
		const { container } = render(MkAd);
		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

		hostState.preferences.forceShowAds = false;
		await nextTick();
		expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(container.querySelector('a')).toBeNull();
		expect(hostState.usageReport).not.toHaveBeenCalled();
	});

	test.each(['managed', 'fallback'] as const)('waits for the pending %s response when a legacy ad becomes eligible', async (mode) => {
		const ios = installControllableIO();
		const response = Promise.withResolvers<Response>();
		const fetchSpy = vi.fn(() => response.promise);
		vi.stubGlobal('fetch', fetchSpy);
		hostState.preferences.displayOfSensitiveAds = 'filtered';
		hostState.instanceAds.splice(0, hostState.instanceAds.length, { ...legacyAd, isSensitive: true });
		const { container } = render(MkAd, { props: { preferForms: ['horizontal-big'] } });
		const placeholder = container.querySelector('[aria-hidden="true"]');
		assert(placeholder);
		ios[0].trigger(placeholder, true);
		await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

		hostState.preferences.displayOfSensitiveAds = 'always';
		await nextTick();
		expect(hostState.usageReport).not.toHaveBeenCalled();
		expect(container.querySelector('a')).toBeNull();

		response.resolve(makeJsonResponse(mode === 'managed' ? VALID_MANAGED : { v: 1, mode: 'fallback', retryAfterSec: 0 }));
		const expected = mode === 'managed' ? CLICK_URL : legacyAd.url;
		await waitFor(() => expect(container.querySelector('a')?.getAttribute('href')).toBe(expected));
		expect(hostState.usageReport).toHaveBeenCalledTimes(mode === 'managed' ? 0 : 1);
	});

	test.each(['sensitive', 'muted'] as const)('rejects a response made %s while serve is in flight', async (change) => {
		const ios = installControllableIO();
		const response = Promise.withResolvers<Response>();
		const fetchSpy = vi.fn(() => response.promise);
		vi.stubGlobal('fetch', fetchSpy);
		const { container } = render(MkAd);
		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

		if (change === 'sensitive') hostState.sensitiveConsent = false;
		else hostState.mutedAds.push(ORG_KEY);
		response.resolve(makeJsonResponse({ ...VALID_MANAGED, ad: { ...VALID_AD, isSensitive: true } }));

		await waitFor(() => expect(container.querySelector('a')?.getAttribute('href')).toBe(legacyAd.url));
		expect(hostState.usageReport).toHaveBeenCalledTimes(1);
	});

	test('keeps a replacement ad blurred when consent resolves for a previous creative', async () => {
		vi.useFakeTimers();
		const ios = installControllableIO();
		const consent = Promise.withResolvers<boolean>();
		hostState.sensitiveConsent = null;
		hostState.requestConsent.mockReturnValue(consent.promise);
		const sensitive = { ...VALID_MANAGED, ttlSec: 30, ad: { ...VALID_AD, isSensitive: true } };
		const fetchSpy = vi.fn()
			.mockResolvedValueOnce(makeJsonResponse(sensitive))
			.mockResolvedValueOnce(makeJsonResponse({
				...sensitive,
				ad: { ...sensitive.ad, id: 'm1123456789abcdef', clickUrl: `${SITE}/_p/v1/c?t=${'B'.repeat(64)}` },
			}));
		vi.stubGlobal('fetch', fetchSpy);
		const { container, getByRole, queryByRole } = render(MkAd);

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);
		await vi.advanceTimersByTimeAsync(0);
		expect(queryByRole('link')).toBeNull();
		await fireEvent.click(getByRole('button', { name: new RegExp(i18n.ts.clickToShow) }));
		expect(hostState.requestConsent).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(25_000);
		const slot = container.firstElementChild!;
		const proximity = ios.find(io => io.elements.has(slot))!;
		proximity.trigger(slot, false);
		proximity.trigger(slot, true);
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(queryByRole('link')).toBeNull();

		hostState.sensitiveConsent = true;
		consent.resolve(true);
		await vi.advanceTimersByTimeAsync(0);
		expectHiddenImage(container);
		expect(queryByRole('link')).toBeNull();
		await fireEvent.click(getByRole('button', { name: new RegExp(i18n.ts.clickToShow) }));
		const anchor = getByRole('link', { name: VALID_AD.alt });
		expect(anchor.getAttribute('href')).toBe(`${SITE}/_p/v1/c?t=${'B'.repeat(64)}`);
		expect(document.activeElement).toBe(anchor);
	});

	test('bypasses /_p/v1/s when specify is set or canHideAds is true', async () => {
		installControllableIO();
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);

		render(MkAd, {
			props: { specify: hostState.instanceAds[0] },
		});
		expect(fetchSpy).not.toHaveBeenCalled();

		cleanup();
		hostState.account = { id: 'me', policies: { canHideAds: true } };
		render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
		});
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test('does not fire impression while sensitive managed ad is blurred and records mute with advertiserKey', async () => {
		const ios = installControllableIO();
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { sendBeacon });
		const fetchSpy = vi.fn(async () => makeJsonResponse({
			...VALID_MANAGED,
			ad: { ...VALID_AD, isSensitive: true },
		}));
		vi.stubGlobal('fetch', fetchSpy);

		const { container, findByRole, getByRole, queryByRole } = render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
		});

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);

		await findByRole('button', { name: new RegExp(i18n.ts.clickToShow) });
		expect(queryByRole('link')).toBeNull();
		expectHiddenImage(container);
		expect(sendBeacon).not.toHaveBeenCalled();

		// Open menu and reduce frequency -> records both ad id and advertiserKey
		await fireEvent.click(getByRole('button', { name: i18n.ts.info }));
		await fireEvent.click(getByRole('button', { name: i18n.ts._ad.reduceFrequencyOfThisAd }));

		expect(hostState.mutedAds).toContain(VALID_AD.id);
		expect(hostState.mutedAds).toContain(ORG_KEY);
		expect(sendBeacon).not.toHaveBeenCalled();
	});

	test.each([false, true])('counts a revealed image once, including after returning from the menu (reopen: %s)', async (reopen) => {
		const ios = installControllableIO();
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { sendBeacon });
		const fetchSpy = vi.fn(async () => makeJsonResponse({
			...VALID_MANAGED,
			ad: { ...VALID_AD, isSensitive: true },
		}));
		vi.stubGlobal('fetch', fetchSpy);

		const { container, findByRole, getByRole, queryByRole } = render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
		});

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);

		const reveal = await findByRole('button', { name: new RegExp(i18n.ts.clickToShow) });
		expect(queryByRole('link')).toBeNull();
		expectHiddenImage(container);
		expect(sendBeacon).not.toHaveBeenCalled();

		// Click blurred ad to reveal
		await fireEvent.click(reveal);
		const anchor = getByRole('link', { name: VALID_AD.alt });
		expect(anchor.getAttribute('href')).toBe(CLICK_URL);
		expect(document.activeElement).toBe(anchor);

		if (reopen) {
			const first = anchor.querySelector('img');
			assert(first);
			expect(first.src).toBe(IMAGE_URL);
			await fireEvent.click(getByRole('button', { name: i18n.ts.info }));
			expect(first.isConnected).toBe(false);
			await fireEvent.click(getByRole('button', { name: i18n.ts._ad.back }));
			expect(document.activeElement).toBe(getByRole('button', { name: i18n.ts.info }));
			expect(container.querySelector('img')).not.toBe(first);
			await fireEvent.load(first);
			expect(ios.some(io => io.elements.has(first))).toBe(false);
			expect(sendBeacon).not.toHaveBeenCalled();
		}

		const img = getByRole('link', { name: VALID_AD.alt }).querySelector('img');
		assert(img);
		expect(img.src).toBe(IMAGE_URL);
		Object.defineProperty(img, 'currentSrc', { value: IMAGE_URL, configurable: true });
		Object.defineProperty(img, 'complete', { value: true, configurable: true });
		Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
		await fireEvent.load(img);
		expect(img.style.display).not.toBe('none');
		expect(sendBeacon).not.toHaveBeenCalled();

		const viewIO = ios.find(io => io.elements.has(img));
		assert(viewIO);
		viewIO.trigger(img, true);

		await waitFor(() => {
			expect(sendBeacon).toHaveBeenCalledTimes(1);
		});
		viewIO.trigger(img, false, true);
		await nextTick();
		expect(sendBeacon).toHaveBeenCalledTimes(1);
		expect(hostState.usageReport).not.toHaveBeenCalled();
	});
});
