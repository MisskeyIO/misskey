/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, assert, beforeAll, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import { nextTick } from 'vue';
import { dateTimeFormat } from '@@/js/intl-const.js';
import { i18n } from '@/i18n.js';
import { observeApiPostDate, readClock } from '@/utility/relative-time-clock.js';

vi.mock('chromatic/isChromatic', () => ({ default: () => false }));

const reference = Date.UTC(2030, 0, 1, 12);
const sevenMinutes = 7 * 60 * 1000;
const sevenMinutesAgo = () => i18n.tsx._ago.minutesAgo({ n: 7 });

let MkTime: typeof import('@/components/global/MkTime.vue')['default'];
let updateInterval: number;
let visibility: DocumentVisibilityState = 'hidden';

function getTimeElement(container: Element) {
	const time = container.querySelector('time');
	assert(time);
	return time;
}

function setVisibility(state: DocumentVisibilityState) {
	visibility = state;
	document.dispatchEvent(new Event('visibilitychange'));
}

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
	vi.setSystemTime(reference);
	vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
	({ default: MkTime } = await import('@/components/global/MkTime.vue'));
	({ TIME_UPDATE_INTERVAL: updateInterval } = await import('@/composables/use-lowres-time.js'));
});

afterEach(() => {
	cleanup();
	setVisibility('hidden');
});

afterAll(() => {
	setVisibility('hidden');
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('MkTime', () => {
	test('updates the same time element from an older note to a new one', async () => {
		const now = Date.now();
		const past = new Date(now - sevenMinutes);
		const { container, rerender: setProps } = render(MkTime, { props: { time: past } });
		const time = getTimeElement(container);

		expect(time.textContent).toBe(sevenMinutesAgo());
		expect(time.title).toBe(dateTimeFormat.format(past));

		await setProps({ time: new Date(now).toISOString() });

		expect(container.querySelector('time')).toBe(time);
		expect(time.textContent).toBe(i18n.ts._ago.justNow);
		expect(time.title).toBe(dateTimeFormat.format(now));
	});

	test.each([0, 1])('resamples the current time when the prop changes between ticks (after %s ticks)', async (ticks) => {
		setVisibility('visible');
		const { container, rerender: setProps } = render(MkTime, { props: { time: Date.now() - sevenMinutes } });
		const time = getTimeElement(container);

		await vi.advanceTimersByTimeAsync(ticks * updateInterval + 5000);
		const now = Date.now();
		await setProps({ time: now });

		expect(container.querySelector('time')).toBe(time);
		expect(time.textContent).toBe(i18n.ts._ago.justNow);
		expect(time.title).toBe(dateTimeFormat.format(now));
	});

	test('updates numeric timestamps, mode and explicit origin on the same instance', async () => {
		const origin = new Date(reference - 120_000);
		const past = origin.getTime() - sevenMinutes;
		const future = origin.getTime() + 15_000;
		const { container, rerender: setProps } = render(MkTime, { props: { time: past, origin, mode: 'absolute' } });
		const time = getTimeElement(container);

		expect(time.textContent).toBe(dateTimeFormat.format(past));
		await setProps({ time: future });
		expect(time.textContent).toBe(dateTimeFormat.format(future));
		expect(time.title).toBe(dateTimeFormat.format(future));

		await setProps({ mode: 'detail' });
		expect(time.textContent).toBe(`${dateTimeFormat.format(future)} (${i18n.tsx._timeIn.seconds({ n: 15 })})`);

		await setProps({ mode: 'relative', origin: new Date(future) });
		expect(time.textContent).toBe(i18n.ts._ago.justNow);
		expect(time.title).toBe(dateTimeFormat.format(future));
	});

	test.each([null, 'invalid-date', NaN, new Date(NaN)])('updates the text and title for an invalid timestamp (%s)', async (invalidTime) => {
		const origin = new Date(reference);
		const { container, rerender: setProps } = render(MkTime, { props: { time: reference, origin } });
		const time = getTimeElement(container);

		await setProps({ time: invalidTime });
		expect(time.textContent).toBe(i18n.ts._ago.invalid);
		expect(time.title).toBe(i18n.ts._ago.invalid);

		await setProps({ time: origin });
		expect(time.textContent).toBe(i18n.ts._ago.justNow);
		expect(time.title).toBe(dateTimeFormat.format(origin));
	});
});

describe('MkTime shared clock', () => {
	test('refreshes immediately when a tab opened in the background first becomes visible', async () => {
		const { container } = render(MkTime, { props: { time: Date.now() } });
		const time = getTimeElement(container);

		await vi.advanceTimersByTimeAsync(sevenMinutes);
		expect(time.textContent).toBe(i18n.ts._ago.justNow);

		setVisibility('visible');
		await nextTick();
		expect(time.textContent).toBe(sevenMinutesAgo());
	});

	test('ticks at the shared interval and catches up on becoming visible again', async () => {
		setVisibility('visible');
		const { container } = render(MkTime, { props: { time: Date.now() } });
		const time = getTimeElement(container);

		await vi.advanceTimersByTimeAsync(updateInterval);
		expect(time.textContent).toBe(i18n.tsx._ago.secondsAgo({ n: 10 }));

		setVisibility('hidden');
		await vi.advanceTimersByTimeAsync(sevenMinutes - updateInterval);
		expect(time.textContent).toBe(i18n.tsx._ago.secondsAgo({ n: 10 }));

		setVisibility('visible');
		await nextTick();
		expect(time.textContent).toBe(sevenMinutesAgo());
	});

	test('uses the next tick after the device clock moves backwards', async () => {
		setVisibility('visible');
		const timestamp = Date.now();
		vi.setSystemTime(timestamp + sevenMinutes);
		const { container } = render(MkTime, { props: { time: timestamp } });
		const time = getTimeElement(container);
		expect(time.textContent).toBe(sevenMinutesAgo());

		vi.setSystemTime(timestamp);
		await vi.advanceTimersByTimeAsync(updateInterval);
		expect(time.textContent).toBe(i18n.tsx._ago.secondsAgo({ n: 10 }));
	});
});

test('updates mounted relative times after confirmation and preserves other modes and intentional future times', async () => {
	const deviceNow = Math.floor(Date.now() / 1000) * 1000;
	vi.setSystemTime(deviceNow);
	setVisibility('visible');
	const serverNow = deviceNow + sevenMinutes;

	function renderTime(timestamp: number, props?: { mode?: 'absolute' | 'detail'; origin?: Date }) {
		return getTimeElement(render(MkTime, { props: { time: timestamp, ...props } }).container);
	}

	function observeServerTime(offset = sevenMinutes) {
		const response = new Response(null, { headers: { Date: new Date(Date.now() + offset).toUTCString() } });
		Object.defineProperty(response, 'url', { value: window.location.origin + '/api/meta' });
		observeApiPostDate(response, readClock());
	}

	const futureMinutes = (n: number) => i18n.tsx._timeIn.minutes({ n });
	const first = renderTime(serverNow);
	const second = renderTime(serverNow + 1000);
	const withOrigin = renderTime(serverNow, { origin: new Date(deviceNow) });
	const absolute = renderTime(serverNow, { mode: 'absolute' });
	const scheduled = deviceNow + 330_000;
	const detail = renderTime(scheduled, { mode: 'detail' });
	const future = renderTime(serverNow + 870_000);

	observeServerTime();
	await nextTick();
	expect(first.textContent).toBe(futureMinutes(7));
	expect(second.textContent).toBe(futureMinutes(7));

	await vi.advanceTimersByTimeAsync(1000);
	observeServerTime();
	await nextTick();

	expect(first.textContent).toBe(i18n.ts._ago.justNow);
	expect(second.textContent).toBe(i18n.ts._ago.justNow);
	expect(first.title).toBe(dateTimeFormat.format(serverNow));
	expect(withOrigin.textContent).toBe(futureMinutes(7));
	expect(absolute.textContent).toBe(dateTimeFormat.format(serverNow));
	expect(detail.textContent).toBe(`${dateTimeFormat.format(scheduled)} (${futureMinutes(5)})`);
	expect(future.textContent).toBe(futureMinutes(14));

	vi.setSystemTime(Date.now() + sevenMinutes);
	// A POST can clear the offset before the next shared clock tick.
	observeServerTime(0);
	await nextTick();
	expect(first.textContent).toBe(i18n.ts._ago.justNow);
	expect(second.textContent).toBe(i18n.ts._ago.justNow);
	expect(withOrigin.textContent).toBe(futureMinutes(7));
	expect(absolute.textContent).toBe(dateTimeFormat.format(serverNow));
	expect(detail.textContent).toBe(`${dateTimeFormat.format(scheduled)} (${futureMinutes(5)})`);
	await vi.advanceTimersByTimeAsync(updateInterval);
	expect(first.textContent).toBe(i18n.tsx._ago.secondsAgo({ n: 10 }));
	expect(second.textContent).toBe(i18n.ts._ago.justNow);
});

test('uses the same corrected age for the relative label and its warning color', async () => {
	setVisibility('visible');
	const year = 365 * 24 * 60 * 60 * 1000;
	const past = Date.now() - year;
	const time = getTimeElement(render(MkTime, { props: { time: past, colored: true } }).container);
	const fixed = getTimeElement(render(MkTime, { props: { time: past, colored: true, origin: new Date() } }).container);
	const oldStyle = time.className;
	expect(oldStyle).not.toBe('');
	for (let i = 0; i < 2; i++) {
		await vi.advanceTimersByTimeAsync(1000);
		const response = new Response(null, { headers: { Date: new Date(Date.now() - year).toUTCString() } });
		Object.defineProperty(response, 'url', { value: window.location.origin + '/api/meta' });
		observeApiPostDate(response, readClock());
	}
	await nextTick();
	expect(time.textContent).toBe(i18n.ts._ago.justNow);
	expect(time.className).toBe('');
	expect(fixed.className).toBe(oldStyle);
	vi.setSystemTime(Date.now() - year);
	await vi.advanceTimersByTimeAsync(updateInterval);
});
