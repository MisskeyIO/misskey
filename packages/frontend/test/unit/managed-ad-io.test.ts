/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { defineComponent, h, nextTick } from 'vue';
import {
	advertiserHints,
	recordAdvertiserDisplay,
	resetManagedAdHistoryForTest,
	withAdvertiserHistoryLock,
} from '@/utility/managed-ad-history.js';
import {
	fetchManagedAd,
	isMkAdSelf,
	parseServe,
	resetManagedAdStateForTest,
	sendImpressionBeacon,
	shouldBypassManagedAd,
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
vi.mock('@/preferences.js', () => ({
	prefer: { s: hostState.preferences },
}));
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
	Object.defineProperty(consentRef, 'value', {
		get: () => hostState.sensitiveConsent,
		set: (v: boolean | null) => { hostState.sensitiveConsent = v; },
	});
	return {
		sensitiveContentConsent: consentRef,
		requestSensitiveContentConsent: () => hostState.requestConsent(),
	};
});
vi.mock('@/components/MkImgWithBlurhash.vue', () => ({
	default: defineComponent({
		props: ['src', 'alt', 'hash', 'forceBlurhash', 'cover', 'width', 'height'],
		setup(props) {
			return () => h('div', { class: 'mock-img-box' }, [
				props.src
					? h('img', {
						src: props.src,
						alt: props.alt ?? '',
						onVnodeMounted: (vnode: { el: unknown }) => {
							const el = vnode.el as HTMLImageElement | null;
							if (!el) return;
							Object.defineProperty(el, 'complete', { value: false, writable: true, configurable: true });
							Object.defineProperty(el, 'naturalWidth', { value: 0, writable: true, configurable: true });
						},
					})
					: null,
			]);
		},
	}),
}));
vi.mock('@/components/MkButton.vue', () => ({
	default: defineComponent({
		setup(_props, { slots, attrs }) {
			return () => h('button', { type: 'button', ...attrs }, slots.default?.());
		},
	}),
}));

import MkAd from '@/components/global/MkAd.vue';

const MkAStub = defineComponent({
	name: 'MkA',
	props: ['to'],
	setup(props, { slots, attrs }) {
		return () => h('a', { ...attrs, 'data-mka': 'true', 'data-to': props.to }, slots.default?.());
	},
});

interface MockIOInstance {
	callback: IntersectionObserverCallback;
	options?: IntersectionObserverInit;
	elements: Set<Element>;
	trigger: (target: Element, isIntersecting: boolean) => void;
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
		trigger(target: Element, isIntersecting: boolean) {
			this.callback(
				[{ target, isIntersecting } as IntersectionObserverEntry],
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
const originalIO = globalThis.IntersectionObserver;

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
	hostState.account = { id: 'me', policies: { canHideAds: false } };
	hostState.preferences.forceShowAds = false;
	hostState.preferences.displayOfSensitiveAds = 'hidden';
	hostState.mutedAds.length = 0;
	hostState.sensitiveConsent = true;
	hostState.usageReport.mockClear();
	hostState.osSuccess.mockClear();
	hostState.requestConsent.mockClear();
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.stubGlobal('fetch', originalFetch);
	vi.stubGlobal('navigator', originalNavigator);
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

	test('helper guards enforce MkA bypass and policy bypass', () => {
		expect(isMkAdSelf({ url: CLICK_URL }, SITE, true)).toBe(false);
		expect(isMkAdSelf({ url: `${SITE}/notes/1` }, SITE, false)).toBe(true);
		expect(shouldBypassManagedAd({ forceShowAds: false, canHideAds: true })).toBe(true);
		expect(shouldBypassManagedAd({ forceShowAds: true, canHideAds: true })).toBe(false);
		expect(shouldBypassManagedAd({ specify: VALID_AD, forceShowAds: true, canHideAds: false })).toBe(true);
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
});

describe('MkAd.vue integration', () => {
	test('renders managed ad as plain <a> with alt, fires single impression beacon, and skips legacy usageReport', async () => {
		const ios = installControllableIO();
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { sendBeacon });
		const fetchSpy = vi.fn(async () => makeJsonResponse(VALID_MANAGED));
		vi.stubGlobal('fetch', fetchSpy);

		const { container } = render(MkAd, {
			props: { preferForms: ['horizontal', 'horizontal-big'] },
			global: { stubs: { MkA: MkAStub } },
		});

		// Pending placeholder reserves space before intersection
		const placeholder = container.querySelector('[aria-hidden="true"]');
		expect(placeholder).toBeTruthy();
		expect(fetchSpy).not.toHaveBeenCalled();

		// Enter proximity
		expect(ios.length).toBeGreaterThanOrEqual(1);
		ios[0].trigger(placeholder!, true);

		await waitFor(() => {
			const anchor = container.querySelector('a');
			expect(anchor).toBeTruthy();
			expect(anchor?.getAttribute('data-mka')).toBeNull();
			expect(anchor?.getAttribute('href')).toBe(CLICK_URL);
			expect(anchor?.getAttribute('target')).toBe('_blank');
			expect(anchor?.getAttribute('rel')).toBe('nofollow noopener');
		});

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

	test('falls back to legacy instance.ads with MkA and legacy usageReport when /_p/v1/s returns fallback', async () => {
		const ios = installControllableIO();
		const fetchSpy = vi.fn(async () => makeJsonResponse({ v: 1, mode: 'fallback', retryAfterSec: 0 }));
		vi.stubGlobal('fetch', fetchSpy);

		const { container } = render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
			global: { stubs: { MkA: MkAStub } },
		});

		const placeholder = container.querySelector('[aria-hidden="true"]');
		ios[0].trigger(placeholder!, true);

		await waitFor(() => {
			const mka = container.querySelector('a[data-mka="true"]');
			expect(mka).toBeTruthy();
			expect(mka?.getAttribute('data-to')).toBe('/about');
		});
		expect(hostState.usageReport).toHaveBeenCalledWith(expect.objectContaining({
			e: 'a',
			i: 'legacy-ad-1',
			a: 'v',
		}));
	});

	test('bypasses /_p/v1/s when specify is set or canHideAds is true', async () => {
		installControllableIO();
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);

		render(MkAd, {
			props: { specify: hostState.instanceAds[0] },
			global: { stubs: { MkA: MkAStub } },
		});
		expect(fetchSpy).not.toHaveBeenCalled();

		cleanup();
		hostState.account = { id: 'me', policies: { canHideAds: true } };
		render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
			global: { stubs: { MkA: MkAStub } },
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

		const { container } = render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
			global: { stubs: { MkA: MkAStub } },
		});

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);

		await waitFor(() => {
			expect(container.querySelector('a')).toBeTruthy();
		});
		// Blurred: no <img> rendered, no beacon fired
		expect(container.querySelector('img')).toBeNull();
		expect(sendBeacon).not.toHaveBeenCalled();

		// Open menu and reduce frequency -> records both ad id and advertiserKey
		const infoBtn = container.querySelector('button')!;
		await fireEvent.click(infoBtn);
		const reduceBtn = Array.from(container.querySelectorAll('button')).find(
			b => b.textContent?.includes('Show this ad less') || b.textContent?.includes('頻度'),
		);
		expect(reduceBtn).toBeTruthy();
		await fireEvent.click(reduceBtn!);

		expect(hostState.mutedAds).toContain(VALID_AD.id);
		expect(hostState.mutedAds).toContain(ORG_KEY);
		expect(sendBeacon).not.toHaveBeenCalled();
	});

	test('fires impression beacon only after user reveals a blurred sensitive managed ad', async () => {
		const ios = installControllableIO();
		const sendBeacon = vi.fn(() => true);
		vi.stubGlobal('navigator', { sendBeacon });
		const fetchSpy = vi.fn(async () => makeJsonResponse({
			...VALID_MANAGED,
			ad: { ...VALID_AD, isSensitive: true },
		}));
		vi.stubGlobal('fetch', fetchSpy);

		const { container } = render(MkAd, {
			props: { preferForms: ['horizontal-big'] },
			global: { stubs: { MkA: MkAStub } },
		});

		ios[0].trigger(container.querySelector('[aria-hidden="true"]')!, true);

		await waitFor(() => {
			expect(container.querySelector('a')).toBeTruthy();
		});
		expect(container.querySelector('img')).toBeNull();
		expect(sendBeacon).not.toHaveBeenCalled();

		// Click blurred ad to reveal
		await fireEvent.click(container.querySelector('a')!);
		await waitFor(() => {
			expect(container.querySelector('img')).toBeTruthy();
		});

		const img = container.querySelector('img') as HTMLImageElement;
		Object.defineProperty(img, 'complete', { value: true, configurable: true });
		Object.defineProperty(img, 'naturalWidth', { value: 1200, configurable: true });
		img.dispatchEvent(new Event('load'));
		await nextTick();

		const viewIO = ios.find(io => io.elements.has(img));
		expect(viewIO).toBeTruthy();
		viewIO!.trigger(img, true);

		await waitFor(() => {
			expect(sendBeacon).toHaveBeenCalledTimes(1);
		});
	});
});
