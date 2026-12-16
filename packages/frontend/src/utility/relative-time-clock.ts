/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { shallowRef } from 'vue';

const MAX_REQUEST_TIME = 1000;
const MAX_WALL_CLOCK_CHANGE = 1000;
const MIN_OFFSET = 30_000;
const MAX_OFFSET_DIFFERENCE = 2000;
const SAMPLE_WINDOW = 5 * 60_000;
const CACHE_STATUS_HEADERS = ['Cache-Status', 'CF-Cache-Status', 'X-Cache'];

type ClockReading = {
	wallTime: number;
	monotonicTime: number;
};

type Sample = {
	received: ClockReading;
	serverTime: number;
	offset: number;
};

const offset = shallowRef(0);
let candidate: Sample | undefined;
let confirmedAt: ClockReading | undefined;

export function getRelativeTimeOffset(): number {
	return offset.value;
}

export function readClock(wallTime = Date.now()): ClockReading {
	return { wallTime, monotonicTime: performance.now() };
}

function hasClockChanged(earlier: ClockReading, now: ClockReading): boolean {
	const elapsed = now.monotonicTime - earlier.monotonicTime;
	return Math.abs(now.wallTime - earlier.wallTime - elapsed) > MAX_WALL_CLOCK_CHANGE;
}

function discardChangedClock(now: ClockReading): void {
	if (candidate && hasClockChanged(candidate.received, now)) candidate = undefined;
	if (confirmedAt && hasClockChanged(confirmedAt, now)) {
		confirmedAt = undefined;
		offset.value = 0;
	}
}

export function checkRelativeTimeClock(wallTime: number): void {
	if (candidate || confirmedAt) discardChangedClock(readClock(wallTime));
}

export function observeApiPostDate(response: Response, started: ClockReading): void {
	const received = readClock();
	discardChangedClock(received);
	const duration = received.monotonicTime - started.monotonicTime;
	if (duration < 0 || duration > MAX_REQUEST_TIME || hasClockChanged(started, received)) return;
	if (!response.ok || response.redirected || !response.url.startsWith(window.location.origin + '/')) return;

	const headers = response.headers;
	const date = headers.get('Date');
	if (date == null || headers.has('Age') || CACHE_STATUS_HEADERS.some(header =>
		/\b(?:TCP_)?(?:hit|stale|updating|revalidated)\b/i.test(headers.get(header) ?? ''),
	)) return;
	const serverTime = Date.parse(date);
	if (!Number.isFinite(serverTime) || new Date(serverTime).toUTCString() !== date) return;

	// HTTP Date が秒単位なので、その秒の中点とリクエスト区間の中点を比較する。
	const observedOffset = serverTime + 500 - (started.wallTime + received.wallTime) / 2;
	const observed = Math.abs(observedOffset) < MIN_OFFSET ? 0 : observedOffset;
	if (Math.abs(observed - offset.value) <= MAX_OFFSET_DIFFERENCE) {
		candidate = undefined;
		return;
	}

	if (candidate && received.monotonicTime - candidate.received.monotonicTime <= SAMPLE_WINDOW) {
		// 同時に送ったリクエストや同じ秒の Date は独立した証拠に数えない。
		if (started.monotonicTime <= candidate.received.monotonicTime || serverTime === candidate.serverTime) return;
		if (serverTime > candidate.serverTime && Math.abs(observed - candidate.offset) <= MAX_OFFSET_DIFFERENCE) {
			confirmedAt = observed === 0 ? undefined : received;
			offset.value = observed;
			candidate = undefined;
			return;
		}
	}

	candidate = { received, serverTime, offset: observed };
}
