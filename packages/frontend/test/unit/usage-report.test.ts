/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { instance } from '@/instance.js';
import { miLocalStorage } from '@/local-storage.js';

vi.mock('@/instance.js', () => ({ instance: { googleAnalyticsId: 'test' } }));
vi.mock('@/utility/misskey-api.js', () => ({ generateClientTransactionId: () => 'test' }));
vi.mock('@/local-storage.js', () => ({
	miLocalStorage: { getItemAsJson: vi.fn() },
	onGtagConsentChange: vi.fn(),
}));

const view = { t: 1, e: 'a', i: 'ad-1', a: 'v' };
const click = { ...view, a: 'c' };
const laterClick = { ...click, t: 2 };
const granted = { ad_user_data: 'granted' };
const denied = { ad_user_data: 'denied' };

describe('ad usage reports during navigation', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.useFakeTimers();
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
		vi.stubGlobal('navigator', {});
		instance.googleAnalyticsId = 'test';
		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(granted);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	test('hands clicks to a keepalive request before navigation even if a service worker is still starting', async () => {
		const postMessage = vi.fn();
		const ready = Promise.withResolvers<{ active: { postMessage: typeof postMessage } }>();
		vi.stubGlobal('navigator', { serviceWorker: { controller: null, ready: ready.promise } });
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(view);
		expect(fetch).not.toHaveBeenCalled();
		vi.advanceTimersByTime(500);
		usageReport(click);
		expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/usage', expect.objectContaining({
			method: 'POST', keepalive: true, body: JSON.stringify([view, click]),
		}));

		vi.stubGlobal('navigator', {});
		usageReport(view);
		ready.resolve({ active: { postMessage } });
		await vi.advanceTimersByTimeAsync(500);
		expect(fetch).toHaveBeenCalledOnce();
		expect(postMessage).not.toHaveBeenCalled();
		vi.advanceTimersByTime(500);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch).toHaveBeenLastCalledWith('/api/usage', expect.objectContaining({ body: JSON.stringify([view]) }));
	});

	test('hands clicks to the active service worker exactly once', async () => {
		const postMessage = vi.fn();
		vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage } } });
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(click);
		expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'usage-report', payload: [click] });
		vi.advanceTimersByTime(2000);
		expect(postMessage).toHaveBeenCalledOnce();
		expect(fetch).not.toHaveBeenCalled();
	});

	test('drops views and clicks when analytics is disabled', async () => {
		instance.googleAnalyticsId = null;
		const postMessage = vi.fn();
		vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage } } });
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(view);
		usageReport(click);
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(2000);
		expect(postMessage).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	test.each([
		{ consent: undefined, label: 'unset' },
		{ consent: { analytics_storage: 'granted' }, label: 'unset ad_user_data' },
		{ consent: denied, label: 'denied' },
	])('resumes on the same page when $label consent becomes granted', async ({ consent }) => {
		const postMessage = vi.fn();
		vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage } } });
		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(consent);
		const { usageReport } = await import('@/utility/usage-report.js');

		usageReport(view);
		expect(vi.getTimerCount()).toBe(0);
		usageReport(click);
		expect(postMessage).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();

		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(granted);
		usageReport(laterClick);
		expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'usage-report', payload: [laterClick] });
	});

	test.each([
		new SyntaxError('Invalid consent JSON'),
		new DOMException('Storage unavailable', 'SecurityError'),
	])('ignores events while consent cannot be read ($name)', async (error) => {
		const { usageReport } = await import('@/utility/usage-report.js');
		vi.mocked(miLocalStorage.getItemAsJson).mockImplementation(() => { throw error; });
		usageReport(view);
		usageReport(click);
		expect(fetch).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);

		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(granted);
		usageReport(laterClick);
		expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/usage', expect.objectContaining({
			body: JSON.stringify([laterClick]),
		}));
	});

	test('excludes a view before consent from the first click after consent', async () => {
		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(undefined);
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(view);
		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(granted);
		usageReport(click);
		vi.advanceTimersByTime(2000);
		expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/usage', expect.objectContaining({
			body: JSON.stringify([click]),
		}));
	});

	test('discards buffered views on withdrawal and sends new events after consent is granted again', async () => {
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(view);
		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(denied);
		vi.advanceTimersByTime(1000);
		usageReport(click);
		expect(fetch).not.toHaveBeenCalled();

		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(granted);
		usageReport(laterClick);
		expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/usage', expect.objectContaining({
			body: JSON.stringify([laterClick]),
		}));
	});

	test.each(['active', 'inactive', 'rejected'] as const)('discards a report on withdrawal while waiting for a service worker (%s)', async outcome => {
		const postMessage = vi.fn();
		const ready = Promise.withResolvers<{ active: { postMessage: typeof postMessage } | null }>();
		vi.stubGlobal('navigator', { serviceWorker: { controller: null, ready: ready.promise } });
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(view);
		vi.advanceTimersByTime(1000);
		expect(postMessage).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();

		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue(denied);
		if (outcome === 'rejected') {
			ready.reject(new Error('Service worker unavailable'));
		} else {
			ready.resolve({ active: outcome === 'active' ? { postMessage } : null });
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(postMessage).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});

	test('keeps at most one batch waiting when service worker activation is delayed', async () => {
		const postMessage = vi.fn();
		const ready = Promise.withResolvers<{ active: { postMessage: typeof postMessage } }>();
		vi.stubGlobal('navigator', { serviceWorker: { controller: null, ready: ready.promise } });
		const { usageReport } = await import('@/utility/usage-report.js');
		const laterView = { ...view, t: 2 };
		usageReport(view);
		vi.advanceTimersByTime(1000);
		usageReport(laterView);
		vi.advanceTimersByTime(1000);
		expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/usage', expect.objectContaining({
			body: JSON.stringify([laterView]),
		}));
		ready.resolve({ active: { postMessage } });
		await vi.advanceTimersByTimeAsync(0);
		expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'usage-report', payload: [view] });
		expect(fetch).toHaveBeenCalledOnce();
	});

	test('sends a buffered view once the service worker is ready while consent remains granted', async () => {
		const postMessage = vi.fn();
		const ready = Promise.withResolvers<{ active: { postMessage: typeof postMessage } }>();
		vi.stubGlobal('navigator', { serviceWorker: { controller: null, ready: ready.promise } });
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(view);
		vi.advanceTimersByTime(1000);
		expect(postMessage).not.toHaveBeenCalled();
		ready.resolve({ active: { postMessage } });
		await vi.advanceTimersByTimeAsync(0);
		expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'usage-report', payload: [view] });
		expect(fetch).not.toHaveBeenCalled();
	});
});
