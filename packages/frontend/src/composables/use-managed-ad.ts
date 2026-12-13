/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import {
	computed,
	nextTick,
	onActivated,
	onBeforeUnmount,
	onDeactivated,
	onMounted,
	shallowRef,
	toRaw,
	watch,
} from 'vue';
import type { ComputedRef, Ref } from 'vue';
import type { instance } from '@/instance.js';
import {
	advertiserHints,
	isManagedAdId,
	isManagedOrgKey,
	recordAdvertiserDisplay,
	trackAdvertiserSessionActivity,
	withAdvertiserHistoryLock,
} from '@/utility/managed-ad-history.js';

const SERVE_TIMEOUT_MS = 1500;
const BREAKER_THRESHOLD = 2;
const BREAKER_OPEN_MS = 300_000;
const EXPIRY_MARGIN_MS = 5000;
const MAX_BODY = 8192;
const MAX_SERVE_URL_BYTES = 2048;

const SITE = 'https://misskey.io';
const MEDIA_ORIGIN = 'https://media.misskeyusercontent.jp';

const BOX = {
	horizontal: [600, 80],
	'horizontal-big': [600, 250],
	vertical: [300, 450],
	square: [300, 300],
} as const;

export type ManagedAdPlace = keyof typeof BOX;
export type ManagedAdPoolBadge = 'creator_support' | 'sponsor' | null;

const TOKEN_RE = /^[A-Za-z0-9_-]{40,1024}$/;
const IMAGE_URL_RE = /^https:\/\/media\.misskeyusercontent\.jp\/mc\/v1\/[0-9a-f]{64}\.webp$/;
const CLICK_URL_RE = /^https:\/\/misskey\.io\/_p\/v1\/c\?t=[A-Za-z0-9_-]{40,1024}$/;
const BLURHASH_RE = /^[0-9A-Za-z#$%*+,\-.:;=?@[\]^_{|}~]{6,64}$/;
const RECENT_ORG_RE = /^o[0-9a-hjkmnp-tv-z]{12}(?::(?:[1-9]|1[0-5]))?$/;

const SERVE_FALLBACK_KEYS = new Set(['v', 'mode', 'retryAfterSec']);
const SERVE_MANAGED_KEYS = new Set(['v', 'mode', 'retryAfterSec', 'ttlSec', 'ad']);
const SERVE_AD_KEYS = new Set([
	'id',
	'advertiserKey',
	'place',
	'imageUrl',
	'width',
	'height',
	'blurhash',
	'alt',
	'clickUrl',
	'impToken',
	'isSensitive',
	'poolBadge',
]);
const LIST_KEYS = new Set(['v', 'ads']);
const LIST_AD_KEYS = new Set([
	'id',
	'place',
	'imageUrl',
	'width',
	'height',
	'blurhash',
	'alt',
	'url',
	'isSensitive',
	'poolBadge',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) return false;
	}
	return true;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isPlace(value: unknown): value is ManagedAdPlace {
	return typeof value === 'string' && Object.hasOwn(BOX, value);
}

function isCanonicalHttpsUrl(raw: string, expectedOrigin: string): boolean {
	try {
		const parsed = new URL(raw);
		return (
			parsed.href === raw &&
			parsed.protocol === 'https:' &&
			parsed.origin === expectedOrigin &&
			parsed.username === '' &&
			parsed.password === '' &&
			parsed.port === '' &&
			parsed.hash === ''
		);
	} catch {
		return false;
	}
}

export interface ManagedAdView {
	readonly id: string;
	readonly advertiserKey?: string;
	readonly url: string;
	readonly imageUrl: string;
	readonly imageBlurhash: string | null;
	readonly place: ManagedAdPlace;
	readonly ratio: 1;
	readonly dayOfWeek: 0;
	readonly isSensitive: boolean;
	readonly alt: string;
	readonly width: number;
	readonly height: number;
	readonly poolBadge: ManagedAdPoolBadge;
}

const managedAdViews = new WeakSet<object>();

export type ManagedAdListItem = Pick<ManagedAdView,
	'id' | 'place' | 'imageUrl' | 'width' | 'height' | 'alt' | 'url' | 'isSensitive' | 'poolBadge'
> & {
	readonly blurhash: string | null;
};

function isListDestination(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > 2048) return false;
	try {
		const parsed = new URL(value);
		return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '';
	} catch {
		return false;
	}
}

export function parseManagedAdListResponse(raw: unknown): ManagedAdListItem[] {
	if (!isPlainRecord(raw) || raw.v !== 1 || !Array.isArray(raw.ads) || !hasOnlyKeys(raw, LIST_KEYS)) return [];

	const ads: ManagedAdListItem[] = [];
	for (const entry of raw.ads) {
		if (!isPlainRecord(entry) || !hasOnlyKeys(entry, LIST_AD_KEYS)) continue;
		const { id, place, imageUrl, width, height, blurhash, alt, url, isSensitive, poolBadge } = entry;
		if (!isManagedAdId(id) || !isPlace(place)) continue;
		if (typeof imageUrl !== 'string' || !IMAGE_URL_RE.test(imageUrl)) continue;
		if (!isIntInRange(width, 1, 4096) || !isIntInRange(height, 1, 4096)) continue;
		if (blurhash !== null && (typeof blurhash !== 'string' || !BLURHASH_RE.test(blurhash))) continue;
		if (typeof alt !== 'string' || alt.length > 200 || !isListDestination(url)) continue;
		if (typeof isSensitive !== 'boolean') continue;
		if (poolBadge !== null && poolBadge !== 'creator_support' && poolBadge !== 'sponsor') continue;
		ads.push({ id, place, imageUrl, width, height, blurhash, alt, url, isSensitive, poolBadge });
	}
	return ads;
}

export function toSpecifyAd(ad: ManagedAdListItem): (typeof instance)['ads'][number] {
	const { blurhash, ...item } = ad;
	const view: ManagedAdView = Object.freeze({
		...item,
		imageBlurhash: blurhash,
		ratio: 1,
		dayOfWeek: 0,
	});
	managedAdViews.add(view);
	return view;
}

export async function fetchManagedAdList(signal?: AbortSignal): Promise<ManagedAdListItem[]> {
	if (signal?.aborted) return [];
	const controller = new AbortController();
	const abort = () => controller.abort();
	const timer = globalThis.setTimeout(abort, SERVE_TIMEOUT_MS);
	signal?.addEventListener('abort', abort, { once: true });

	let resolveAbort: () => void = () => {};
	const aborted = new Promise<ManagedAdListItem[]>((resolve) => {
		resolveAbort = () => resolve([]);
		controller.signal.addEventListener('abort', resolveAbort, { once: true });
	});

	try {
		return await Promise.race([
			aborted,
			(async () => {
				const response = await globalThis.fetch('/_p/v1/list', {
					mode: 'same-origin',
					credentials: 'omit',
					redirect: 'error',
					headers: { Accept: 'application/json' },
					signal: controller.signal,
				});
				if (response.status !== 200) return [];
				return parseManagedAdListResponse(await response.json());
			})(),
		]);
	} catch {
		return [];
	} finally {
		globalThis.clearTimeout(timer);
		signal?.removeEventListener('abort', abort);
		controller.signal.removeEventListener('abort', resolveAbort);
	}
}

export type ParsedServe =
	| { mode: 'fallback'; retryAfterSec: number }
	| {
		mode: 'managed';
		retryAfterSec: number;
		ttlSec: number;
		impToken: string;
		view: ManagedAdView;
	};

export interface ImpressionEventBody {
	v: 1;
	t: string;
	d?: number;
	w?: number;
	h?: number;
}

function parseCreative(ad: Record<string, unknown>) {
	if (typeof ad.imageUrl !== 'string' || !IMAGE_URL_RE.test(ad.imageUrl) || !isCanonicalHttpsUrl(ad.imageUrl, MEDIA_ORIGIN)) {
		return null;
	}
	if (!isIntInRange(ad.width, 1, 4096) || !isIntInRange(ad.height, 1, 4096)) return null;
	if (ad.blurhash !== null && (typeof ad.blurhash !== 'string' || !BLURHASH_RE.test(ad.blurhash))) return null;
	if (typeof ad.alt !== 'string' || ad.alt.length > 200) return null;

	return {
		imageUrl: ad.imageUrl,
		imageBlurhash: ad.blurhash,
		width: ad.width,
		height: ad.height,
		alt: ad.alt,
	};
}

function parseServeAd(ad: unknown): { view: ManagedAdView; impToken: string } | null {
	if (!isPlainRecord(ad) || !hasOnlyKeys(ad, SERVE_AD_KEYS)) return null;
	if (!isManagedAdId(ad.id)) return null;
	if (ad.advertiserKey !== undefined && !isManagedOrgKey(ad.advertiserKey)) return null;
	if (!isPlace(ad.place)) return null;
	if (typeof ad.clickUrl !== 'string' || !CLICK_URL_RE.test(ad.clickUrl) || !isCanonicalHttpsUrl(ad.clickUrl, SITE)) {
		return null;
	}
	if (typeof ad.impToken !== 'string' || !TOKEN_RE.test(ad.impToken)) return null;
	if (typeof ad.isSensitive !== 'boolean') return null;
	if (ad.poolBadge !== null && ad.poolBadge !== 'creator_support' && ad.poolBadge !== 'sponsor') return null;

	const creative = parseCreative(ad);
	if (creative == null) return null;

	const view: ManagedAdView = Object.freeze({
		...creative,
		id: ad.id,
		...(ad.advertiserKey === undefined ? {} : { advertiserKey: ad.advertiserKey }),
		url: ad.clickUrl,
		place: ad.place,
		ratio: 1,
		dayOfWeek: 0,
		isSensitive: ad.isSensitive,
		poolBadge: ad.poolBadge,
	});

	return { view, impToken: ad.impToken };
}

export function parseServe(input: unknown): ParsedServe | null {
	if (!isPlainRecord(input) || input.v !== 1 || !isIntInRange(input.retryAfterSec, 0, 86400)) return null;

	if (input.mode === 'fallback') {
		if (!hasOnlyKeys(input, SERVE_FALLBACK_KEYS)) return null;
		return { mode: 'fallback', retryAfterSec: input.retryAfterSec };
	}

	if (input.mode !== 'managed' || !hasOnlyKeys(input, SERVE_MANAGED_KEYS) || !isIntInRange(input.ttlSec, 30, 3600)) return null;
	const ad = parseServeAd(input.ad);
	if (ad == null) return null;

	return {
		mode: 'managed',
		retryAfterSec: input.retryAfterSec,
		ttlSec: input.ttlSec,
		...ad,
	};
}

export function shouldBypassManagedAd(options: {
	specify?: unknown;
	forceShowAds: boolean;
	canHideAds: boolean;
}): boolean {
	return options.specify != null || (!options.forceShowAds && options.canHideAds);
}

export function isMkAdSelf(
	ad: { url: string } | null | undefined,
	origin: string,
	managed: boolean,
): boolean {
	if (managed || ad == null) return false;
	try {
		return new URL(ad.url).origin === origin;
	} catch {
		return false;
	}
}

export interface ManagedAdQuery {
	places: readonly string[];
	mutedIds?: readonly string[];
	seenIds?: readonly string[];
	excludedOrgs?: readonly string[];
	recentOrgs?: readonly string[];
	excludeSensitive?: boolean;
}

function buildServeUrl(
	places: readonly ManagedAdPlace[],
	exclude: readonly string[],
	seenIds: readonly string[],
	excludedOrgs: readonly string[],
	recentOrgs: readonly string[],
	excludeSensitive: boolean,
) {
	const encoder = new TextEncoder();
	const encodedLength = (value: string) => encoder.encode(value).length;
	const trimRo = [...recentOrgs];
	const trimSeen = [...seenIds];
	const trimExclude = [...exclude];
	const make = () => {
		const params = new URLSearchParams({ v: '1', p: places.join(',') });
		if (trimExclude.length) params.set('exclude', trimExclude.join(','));
		if (trimSeen.length) params.set('seen', trimSeen.join(','));
		if (excludedOrgs.length) params.set('eo', excludedOrgs.join(','));
		if (trimRo.length) params.set('ro', trimRo.join(','));
		if (excludeSensitive) params.set('ns', '1');
		return { params, url: `${SITE}/_p/v1/s?${params}` };
	};
	let built = make();
	while (encodedLength(built.url) > MAX_SERVE_URL_BYTES && trimRo.length > 0) {
		trimRo.pop();
		built = make();
	}
	while (encodedLength(built.url) > MAX_SERVE_URL_BYTES && trimSeen.length > 0) {
		trimSeen.shift();
		built = make();
	}
	while (encodedLength(built.url) > MAX_SERVE_URL_BYTES && trimExclude.length > 0) {
		trimExclude.shift();
		built = make();
	}
	return built;
}

function uniqueValid(
	values: readonly string[] | undefined,
	predicate: (value: string) => boolean,
	limit: number,
	keepLatest: boolean,
): string[] {
	if (!values || values.length === 0) return [];
	if (keepLatest) {
		return [...new Set(values.filter(predicate).reverse())].slice(0, limit).reverse();
	}
	return [...new Set(values.filter(predicate))].slice(0, limit);
}

export async function fetchManagedAd(
	query: ManagedAdQuery,
	signal?: AbortSignal,
	fetcher: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, init),
): Promise<ParsedServe | null> {
	const places = [...new Set(query.places.filter(isPlace))];
	if (places.length === 0 || places.length > 4) return null;

	const exclude = uniqueValid(query.mutedIds, isManagedAdId, 32, true);
	const seenIds = uniqueValid(query.seenIds, isManagedAdId, 8, true);
	const excludedOrgs = uniqueValid(query.excludedOrgs, isManagedOrgKey, 32, false);
	const recentOrgs = uniqueValid(query.recentOrgs, (item) => RECENT_ORG_RE.test(item), 32, false);

	const { url } = buildServeUrl(
		places,
		exclude,
		seenIds,
		excludedOrgs,
		recentOrgs,
		Boolean(query.excludeSensitive),
	);
	if (new TextEncoder().encode(url).length > MAX_SERVE_URL_BYTES) return null;

	const timeout = new AbortController();
	const timer = globalThis.setTimeout(() => timeout.abort(), SERVE_TIMEOUT_MS);
	const abort = () => timeout.abort();
	signal?.addEventListener('abort', abort, { once: true });
	if (signal?.aborted) abort();

	let resolveAbort: () => void = () => {};
	const aborted = new Promise<null>((resolve) => {
		resolveAbort = () => resolve(null);
		timeout.signal.addEventListener('abort', resolveAbort, { once: true });
	});

	try {
		if (timeout.signal.aborted) return null;
		return await Promise.race([
			aborted,
			(async () => {
				const response = await fetcher(url, {
					mode: 'same-origin',
					credentials: 'omit',
					cache: 'no-store',
					redirect: 'error',
					headers: { Accept: 'application/json' },
					signal: timeout.signal,
				});
				if (response.status !== 200) {
					void response.body?.cancel().catch(() => {});
					return null;
				}
				if (!response.body) return null;
				const reader = response.body.getReader();
				const bytes = new Uint8Array(MAX_BODY);
				let size = 0;
				try {
					while (true) {
						const part = await reader.read();
						if (part.done) break;
						if (size + part.value.length > MAX_BODY) {
							void reader.cancel().catch(() => {});
							return null;
						}
						bytes.set(part.value, size);
						size += part.value.length;
					}
				} finally {
					reader.releaseLock();
				}
				const reply = parseServe(
					JSON.parse(
						new TextDecoder('utf-8', { fatal: true }).decode(
							bytes.subarray(0, size),
						),
					),
				);
				if (
					reply?.mode === 'managed' &&
					(!places.includes(reply.view.place) ||
						exclude.includes(reply.view.id) ||
						(reply.view.advertiserKey != null &&
							excludedOrgs.includes(reply.view.advertiserKey)) ||
						(query.excludeSensitive && reply.view.isSensitive))
				) {
					return null;
				}
				return reply;
			})(),
		]);
	} catch {
		return null;
	} finally {
		globalThis.clearTimeout(timer);
		signal?.removeEventListener('abort', abort);
		timeout.signal.removeEventListener('abort', resolveAbort);
	}
}

export function sendImpressionBeacon(event: ImpressionEventBody): void {
	if (
		event.v !== 1 ||
		typeof event.t !== 'string' ||
		!TOKEN_RE.test(event.t) ||
		(event.d !== undefined && !isIntInRange(event.d, 0, 600_000)) ||
		(event.w !== undefined && !isIntInRange(event.w, 0, 8192)) ||
		(event.h !== undefined && !isIntInRange(event.h, 0, 8192))
	) {
		return;
	}
	const url = `${SITE}/_p/v1/e`;
	const body = JSON.stringify({
		v: 1,
		t: event.t,
		...(event.d === undefined ? {} : { d: event.d }),
		...(event.w === undefined ? {} : { w: event.w }),
		...(event.h === undefined ? {} : { h: event.h }),
	});
	try {
		if (globalThis.navigator?.sendBeacon?.(url, body)) return;
	} catch {
		// keepalive fetch へフォールバック
	}
	void (async () => {
		try {
			await globalThis.fetch(url, {
				method: 'POST',
				body,
				keepalive: true,
				mode: 'same-origin',
				credentials: 'omit',
				cache: 'no-store',
				headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
			});
		} catch {
			// 再送しない
		}
	})();
}

// ---- タブ内で全枠が共有する状態 ----
let failCount = 0;
let openUntil = 0; // サーキットブレーカ
let suppressUntil = 0; // retryAfterSec
const seen: string[] = [];
const SS_KEY = 'mkp1:hold';

try {
	openUntil = Number(globalThis.sessionStorage?.getItem(SS_KEY)) || 0;
} catch {
	// ignore
}

function recordFailure(): void {
	if (++failCount >= BREAKER_THRESHOLD) {
		openUntil = Date.now() + BREAKER_OPEN_MS;
		try {
			globalThis.sessionStorage?.setItem(SS_KEY, String(openUntil));
		} catch {
			// ignore
		}
	}
}

export function resetManagedAdStateForTest(): void {
	failCount = 0;
	openUntil = 0;
	suppressUntil = 0;
	seen.length = 0;
	try {
		globalThis.sessionStorage?.removeItem(SS_KEY);
	} catch {
		// ignore
	}
}

export interface ManagedAdOptions {
	slotEl: Readonly<Ref<HTMLElement | null>>;
	origin: string;
	enabled: () => boolean;
	places: () => readonly string[];
	mutedIds: () => readonly string[];
	mutedAdvertiserKeys?: () => readonly string[];
	excludeSensitive: () => boolean;
	currentId: () => string | null | undefined;
	scrollRoot?: () => Element | null;
	onResolve: (ad: ManagedAdView | null) => void;
}

export interface UseManagedAdReturn {
	pending: Ref<boolean>;
	reserveStyle: ComputedRef<{
		width: string;
		aspectRatio: string;
		margin: string;
	}>;
	isManaged: (x: unknown) => x is ManagedAdView;
}

export function useManagedAd(o: ManagedAdOptions): UseManagedAdReturn {
	const supported =
		o.origin === SITE &&
		typeof globalThis.IntersectionObserver === 'function' &&
		typeof globalThis.MutationObserver === 'function' &&
		typeof globalThis.AbortController === 'function' &&
		typeof globalThis.fetch === 'function';

	const canStart = (): boolean => {
		try {
			return (
				supported &&
				o.enabled() &&
				Date.now() >= openUntil &&
				Date.now() >= suppressUntil
			);
		} catch {
			return false;
		}
	};

	type Phase = 'off' | 'idle' | 'requesting' | 'managed' | 'done';
	let phase: Phase = canStart() ? 'idle' : 'off';
	const pending = shallowRef(phase === 'idle');
	let cur: {
		view: ManagedAdView;
		impToken: string;
		expiresAt: number;
		sent: boolean;
	} | null = null;
	let active = false;
	let stopTrackingActivity: (() => void) | undefined;
	let gen = 0;
	let proxIO: IntersectionObserver | null = null;
	let viewIO: IntersectionObserver | null = null;
	let domMO: MutationObserver | null = null;
	let reqAbort: AbortController | null = null;
	let expTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
	let img: HTMLImageElement | null = null;
	let inView = false;
	let displayCheck: AbortController | null = null;
	let leftSinceExpiry = false;

	function teardown(): void {
		gen++;
		proxIO?.disconnect();
		proxIO = null;
		unbindImg();
		domMO?.disconnect();
		domMO = null;
		globalThis.clearTimeout(expTimer);
		expTimer = undefined;
		reqAbort?.abort();
		reqAbort = null;
	}

	function resolve(view: ManagedAdView | null): void {
		pending.value = false;
		try {
			o.onResolve(view);
		} catch {
			// ホスト側例外で広告枠以外を壊さない
		}
	}

	function toFallback(failed: boolean): void {
		if (failed) recordFailure();
		teardown();
		phase = 'done';
		cur = null;
		resolve(null);
	}

	function armProximity(): void {
		const el = o.slotEl.value;
		if (el == null || proxIO != null) return;
		let root: Element | null = null;
		try {
			root = o.scrollRoot?.() ?? null;
		} catch {
			root = null;
		}
		const observer = new globalThis.IntersectionObserver(
			(entries) => {
				if (!active || proxIO !== observer) return;
				const hit = entries.at(-1)?.isIntersecting === true;
				if (phase === 'idle') {
					if (hit) {
						proxIO?.disconnect();
						proxIO = null;
						if (canStart()) void request();
						else toFallback(false);
					}
				} else if (phase === 'managed') {
					// 期限切れ後、一度離れて再接近したら再取得
					if (!hit) leftSinceExpiry = true;
					else if (leftSinceExpiry) restart();
				}
			},
			{ root, rootMargin: '200px 0px 200px 0px', threshold: 0 },
		);
		proxIO = observer;
		observer.observe(el);
	}

	function restart(): void {
		if (!canStart()) {
			toFallback(false);
			return;
		}
		teardown();
		void request(); // 表示中の旧クリエイティブは応答まで残す（プレースホルダへ戻さない）
	}

	function isAllowed(view: ManagedAdView): boolean {
		const muted = o.mutedIds();
		return (
			o.enabled() &&
			!(view.isSensitive && o.excludeSensitive()) &&
			!muted.includes(view.id) &&
			(view.advertiserKey == null ||
				(!muted.includes(view.advertiserKey) && !o.mutedAdvertiserKeys?.().includes(view.advertiserKey)))
		);
	}

	async function request(): Promise<void> {
		phase = 'requesting';
		const my = ++gen;
		const ac = new globalThis.AbortController();
		reqAbort = ac;
		let parsed: ParsedServe | null = null;
		const timer = globalThis.setTimeout(() => ac.abort(), SERVE_TIMEOUT_MS);
		try {
			const muted = o.mutedIds();
			const mutedKeys = [...muted, ...(o.mutedAdvertiserKeys?.() ?? [])];
			const hints = await withAdvertiserHistoryLock(
				() => advertiserHints(Date.now(), muted, mutedKeys),
				ac.signal,
			);
			ac.signal.throwIfAborted();
			parsed = await fetchManagedAd(
				{
					places: o.places(),
					mutedIds: muted,
					excludedOrgs: hints.excluded,
					recentOrgs: hints.recent,
					seenIds: seen,
					excludeSensitive: o.excludeSensitive(),
				},
				ac.signal,
			);
			if (parsed?.mode === 'managed' && !isAllowed(parsed.view)) {
				parsed = { mode: 'fallback', retryAfterSec: parsed.retryAfterSec };
			}
		} catch {
			// ホストの設定取得失敗は既存広告へ
			parsed = null;
		} finally {
			globalThis.clearTimeout(timer);
		}

		if (my !== gen || !active) return; // unmount / deactivate による中断は失敗に数えない
		reqAbort = null;
		if (parsed == null) return toFallback(true);
		failCount = 0;
		if (parsed.retryAfterSec > 0) {
			suppressUntil = Date.now() + parsed.retryAfterSec * 1000;
		}
		if (parsed.mode === 'fallback') return toFallback(false);

		managedAdViews.add(parsed.view);
		cur = {
			view: parsed.view,
			impToken: parsed.impToken,
			expiresAt: Date.now() + parsed.ttlSec * 1000 - EXPIRY_MARGIN_MS,
			sent: false,
		};
		phase = 'managed';
		const idx = seen.indexOf(parsed.view.id);
		if (idx >= 0) seen.splice(idx, 1);
		seen.push(parsed.view.id);
		if (seen.length > 8) seen.shift();
		resolve(parsed.view);
		await nextTick();
		if (my === gen && active) track();
	}

	// ---- ビューアブル計測 ----
	function track(): void {
		const el = o.slotEl.value;
		if (cur == null || el == null || expTimer !== undefined) return;
		expTimer = globalThis.setTimeout(onExpire, Math.max(0, cur.expiresAt - Date.now()));
		if (cur.sent) return;
		const observer = new globalThis.MutationObserver(() => {
			if (domMO === observer) bindImg();
		});
		domMO = observer;
		observer.observe(el, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ['src'],
		});
		bindImg();
	}

	function onExpire(): void {
		// 以後は計測しない。離脱→再接近で再取得
		teardown();
		leftSinceExpiry = false;
		armProximity();
	}

	function unbindImg(): void {
		displayCheck?.abort();
		displayCheck = null;
		viewIO?.disconnect();
		viewIO = null;
		globalThis.document?.removeEventListener('visibilitychange', evaluate);
		if (img) {
			img.removeEventListener('load', onImgLoad);
			img.removeEventListener('error', onImgError);
		}
		img = null;
		inView = false;
	}

	function bindImg(): void {
		if (cur == null || cur.sent) return;
		if (
			img != null &&
			(!img.isConnected || img.src !== cur.view.imageUrl)
		) {
			unbindImg(); // メニュー開閉等で <img> が作り直された
		}
		if (img != null) return;
		const want = cur.view.imageUrl;
		const found =
			[...(o.slotEl.value?.querySelectorAll('img') ?? [])].find(
				(x) => x.src === want,
			) ?? null;
		if (found == null) return; // センシティブ広告の開示前は画像の src がないため計測しない
		img = found;
		if (img.complete && (!img.currentSrc || img.currentSrc === want)) {
			if (img.naturalWidth > 0) onImgLoad();
			else onImgError();
			return;
		}
		img.addEventListener('load', onImgLoad, { once: true });
		img.addEventListener('error', onImgError, { once: true });
	}

	function onImgError(): void {
		toFallback(true); // 画像ブロック・破損は失敗として数える
	}

	function onImgLoad(): void {
		if (img == null || cur == null || viewIO != null) return;
		const observer = new globalThis.IntersectionObserver(
			(entries) => {
				if (viewIO === observer) onView(entries);
			},
			{
				root: null,
				threshold: 0,
			},
		);
		viewIO = observer;
		observer.observe(img);
		globalThis.document?.addEventListener('visibilitychange', evaluate);
	}

	function onView(entries: IntersectionObserverEntry[]): void {
		const entry = entries.at(-1);
		if (img == null || entry?.target !== img) return;
		inView = entry.isIntersecting;
		void evaluate();
	}

	function conditionsMet(): boolean {
		return (
			cur != null &&
			!cur.sent &&
			inView &&
			globalThis.document?.visibilityState === 'visible' &&
			img?.isConnected === true &&
			img.complete &&
			img.naturalWidth > 0 &&
			img.src === cur.view.imageUrl &&
			(img.currentSrc || img.src) === cur.view.imageUrl &&
			Date.now() < cur.expiresAt &&
			o.currentId() === cur.view.id
		);
	}

	async function evaluate(): Promise<void> {
		try {
			if (displayCheck != null || !conditionsMet()) return;
			const displayed = cur;
			if (displayed == null) return;
			if (!isAllowed(displayed.view)) {
				toFallback(false);
				return;
			}
			const key = displayed.view.advertiserKey;
			if (!key) {
				send(0);
				return;
			}

			const check = new globalThis.AbortController();
			displayCheck = check;
			try {
				await withAdvertiserHistoryLock(() => {
					if (cur !== displayed || !conditionsMet()) return;
					const muted = o.mutedIds();
					const mutedKeys = [...muted, ...(o.mutedAdvertiserKeys?.() ?? [])];
					if (!isAllowed(displayed.view) || !recordAdvertiserDisplay(key, displayed.view.id, Date.now(), muted, mutedKeys)) {
						toFallback(false);
					} else {
						send(0);
					}
				}, check.signal);
			} finally {
				if (displayCheck === check) displayCheck = null;
			}
		} catch {
			// 対象画像の差し替えやロックの中断後は計測しない
		}
	}

	function send(dwellMs: number): void {
		if (cur == null || cur.sent || img == null) return;
		cur.sent = true;
		const rect = img.getBoundingClientRect();
		sendImpressionBeacon({
			v: 1,
			t: cur.impToken,
			d: Math.min(dwellMs, 600_000),
			w: Math.min(Math.round(rect.width), 8192),
			h: Math.min(Math.round(rect.height), 8192),
		});

		unbindImg();
		domMO?.disconnect();
		domMO = null;
	}

	// ---- ライフサイクル ----
	function resume(): void {
		if (active) return;
		active = true;
		if (phase === 'idle' || phase === 'managed') {
			stopTrackingActivity = trackAdvertiserSessionActivity();
		}
		if (phase === 'idle') {
			armProximity();
		} else if (phase === 'managed' && cur != null) {
			if (Date.now() >= cur.expiresAt) restart();
			else if (viewIO == null && expTimer === undefined) track();
		}
	}

	function suspend(): void {
		active = false;
		stopTrackingActivity?.();
		stopTrackingActivity = undefined;
		teardown();
		if (phase === 'requesting') phase = cur != null ? 'managed' : 'idle';
	}

	onMounted(resume);
	onActivated(resume); // KeepAlive 配下では初回 mount 時にも呼ばれるため resume は冪等
	onDeactivated(suspend);
	onBeforeUnmount(suspend);

	watch(o.enabled, (enabled) => {
		if (!enabled && (phase === 'idle' || phase === 'requesting' || phase === 'managed')) {
			toFallback(false);
		}
	});

	// ホストが別の広告へ差し替えた（頻度低下・センシティブ除外）ら計測を放棄する
	watch(
		() => {
			try {
				return o.currentId();
			} catch {
				return null;
			}
		},
		(id) => {
			if (phase === 'managed' && cur != null && id !== cur.view.id) {
				teardown();
				phase = 'done';
				cur = null;
			}
		},
		{ flush: 'sync' },
	);

	const reserveStyle = computed(() => {
		const [w, h] = BOX[o.places().find(isPlace) ?? 'square'];
		return {
			width: `min(${w}px, 100%)`,
			aspectRatio: `${w} / ${h}`,
			margin: '0 auto',
		};
	});

	const isManaged = (x: unknown): x is ManagedAdView =>
		x != null && typeof x === 'object' && managedAdViews.has(toRaw(x));

	return { pending, reserveStyle, isManaged };
}
