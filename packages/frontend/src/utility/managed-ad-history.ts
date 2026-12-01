/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const STORAGE_KEY = 'mkp1:advertisers';
const DAY_MS = 86_400_000;
const SESSION_IDLE_MS = 30 * 60_000;
const BILLING_WINDOW_MS = 15 * 60_000;
const MAX_STORED_DISPLAYS = 256;
const RECENT_BOOST = [2, 1] as const;

const AD_ID_RE = /^m[0-9a-hjkmnp-tv-z]{16}$/;
const ORG_KEY_RE = /^o[0-9a-hjkmnp-tv-z]{12}$/;

export type ManagedAdId = string;
export type ManagedOrgKey = string;

export function isManagedAdId(value: unknown): value is ManagedAdId {
	return typeof value === 'string' && AD_ID_RE.test(value);
}

export function isManagedOrgKey(value: unknown): value is ManagedOrgKey {
	return typeof value === 'string' && ORG_KEY_RE.test(value);
}

type Entry = { key: ManagedOrgKey; adId: ManagedAdId; at: number };
type History = { activityAt: number; sessionStart: number; displays: Entry[] };

let memory: History | undefined;
let storageFailed = false;

function isTimestamp(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parsePersisted(raw: string | null): History | undefined {
	const value: unknown = JSON.parse(raw ?? 'null');
	if (value == null || typeof value !== 'object') return undefined;
	const rec = value as Record<string, unknown>;
	if (
		!isTimestamp(rec.activityAt) ||
		!isTimestamp(rec.sessionStart) ||
		!Array.isArray(rec.displays)
	) {
		return undefined;
	}
	const displays: Entry[] = [];
	for (const item of rec.displays) {
		if (item == null || typeof item !== 'object') continue;
		const entry = item as Record<string, unknown>;
		if (
			isManagedOrgKey(entry.key) &&
			isManagedAdId(entry.adId) &&
			isTimestamp(entry.at)
		) {
			displays.push({ key: entry.key, adId: entry.adId, at: entry.at });
		}
	}
	displays.sort((a, b) => a.at - b.at);
	return {
		activityAt: rec.activityAt,
		sessionStart: rec.sessionStart,
		displays,
	};
}

function load(now: number): History {
	let prior = memory;
	try {
		if (!storageFailed && globalThis.localStorage) {
			prior = parsePersisted(globalThis.localStorage.getItem(STORAGE_KEY));
		}
	} catch {
		// ブラウザ設定等で storage が利用できない場合はメモリのみで継続
	}
	const activityAt = prior?.activityAt ?? 0;
	return {
		activityAt: now,
		sessionStart:
			prior && now >= activityAt && now - activityAt < SESSION_IDLE_MS
				? prior.sessionStart
				: now,
		displays:
			prior?.displays
				.filter(({ at }) => at > now - DAY_MS && at <= now)
				.slice(-MAX_STORED_DISPLAYS) ?? [],
	};
}

function save(hist: History): void {
	memory = hist;
	try {
		if (!storageFailed) {
			globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(hist));
		}
	} catch {
		storageFailed = true;
	}
}

export function resetManagedAdHistoryForTest(): void {
	memory = undefined;
	storageFailed = false;
	watchingActivity = false;
	lastTouch = -Infinity;
}

export function withAdvertiserHistoryLock<T>(action: () => T): T | Promise<T> {
	const locks = globalThis.navigator?.locks;
	if (!locks) return action();
	let started = false;
	try {
		return locks
			.request(STORAGE_KEY, () => {
				started = true;
				return action();
			})
			.catch((error: unknown) => {
				if (started) throw error;
				return action();
			});
	} catch {
		return action();
	}
}

function orgHistory(hist: History, now: number) {
	const currentWindow = Math.floor(now / BILLING_WINDOW_MS);
	const recentRank = new Map<ManagedOrgKey, number>();
	for (
		let i = hist.displays.length - 1;
		i >= 0 && recentRank.size < RECENT_BOOST.length;
		i--
	) {
		const entry = hist.displays[i];
		if (entry && !recentRank.has(entry.key)) {
			recentRank.set(entry.key, recentRank.size);
		}
	}
	const stats = new Map<ManagedOrgKey, { lastAt: number; inWindow: boolean }>();
	for (const { key, at } of hist.displays) {
		const inWindow = Math.floor(at / BILLING_WINDOW_MS) === currentWindow;
		const existing = stats.get(key);
		if (!existing) {
			stats.set(key, { lastAt: at, inWindow });
		} else {
			if (at > existing.lastAt) existing.lastAt = at;
			if (inWindow) existing.inWindow = true;
		}
	}
	return [...stats.entries()]
		.map(([key, { lastAt, inWindow }]) => {
			const rank = recentRank.get(key);
			const boost = rank === undefined ? 0 : (RECENT_BOOST[rank] ?? 0);
			const penalty = (inWindow ? 4 : 0) + boost;
			return { key, lastAt, penalty };
		})
		.filter(({ penalty }) => penalty > 0)
		.sort((a, b) => b.lastAt - a.lastAt);
}

function mutedOrganizations(
	hist: History,
	mutedIds: readonly string[],
	mutedKeys: readonly string[],
): Set<ManagedOrgKey> {
	const excluded = new Set<ManagedOrgKey>(mutedKeys.filter(isManagedOrgKey));
	for (const { key, adId } of hist.displays) {
		if (mutedIds.includes(adId)) excluded.add(key);
	}
	return excluded;
}

export function advertiserHints(
	now: number,
	mutedIds: readonly string[] = [],
	mutedKeys: readonly string[] = [],
): { excluded: ManagedOrgKey[]; recent: string[] } {
	const hist = load(now);
	save(hist);
	const excluded = mutedOrganizations(hist, mutedIds, mutedKeys);
	const recent: string[] = [];
	for (const { key, penalty } of orgHistory(hist, now)) {
		if (!excluded.has(key)) recent.push(`${key}:${penalty}`);
	}
	return { excluded: [...excluded].slice(0, 32), recent: recent.slice(0, 32) };
}

export function recordAdvertiserDisplay(
	key: ManagedOrgKey,
	adId: ManagedAdId,
	now: number,
	mutedIds: readonly string[] = [],
	mutedKeys: readonly string[] = [],
): boolean {
	const hist = load(now);
	if (
		mutedIds.includes(adId) ||
		mutedOrganizations(hist, mutedIds, mutedKeys).has(key)
	) {
		return false;
	}
	hist.displays.push({ key, adId, at: now });
	if (hist.displays.length > MAX_STORED_DISPLAYS) {
		hist.displays = hist.displays.slice(-MAX_STORED_DISPLAYS);
	}
	save(hist);
	return true;
}

let watchingActivity = false;
let lastTouch = -Infinity;

export function trackAdvertiserSessionActivity(): void {
	const doc = globalThis.document;
	if (watchingActivity || !doc?.addEventListener) return;
	watchingActivity = true;
	const touch = () => {
		const now = Date.now();
		if (now >= lastTouch && now - lastTouch < 60_000) return;
		lastTouch = now;
		void withAdvertiserHistoryLock(() => save(load(Date.now())));
	};
	for (const eventName of ['pointerdown', 'keydown', 'scroll'] as const) {
		doc.addEventListener(eventName, touch, { passive: true, capture: true });
	}
}
