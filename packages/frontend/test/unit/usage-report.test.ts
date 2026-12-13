/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { miLocalStorage } from '@/local-storage.js';

vi.mock('@/instance.js', () => ({ instance: { googleAnalyticsId: 'test' } }));
vi.mock('@/utility/misskey-api.js', () => ({ generateClientTransactionId: () => 'test' }));
vi.mock('@/local-storage.js', () => ({ miLocalStorage: { getItemAsJson: vi.fn() } }));

const view = { t: 1, e: 'a', i: 'ad-1', a: 'v' };
const click = { ...view, a: 'c' };

describe('ad usage reports during navigation', () => {
	beforeEach(() => {
		vi.resetModules();
		vi.useFakeTimers();
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue({ ad_user_data: 'granted' });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	test('hands clicks to a keepalive request before navigation even if a service worker is still starting', async () => {
		vi.stubGlobal('navigator', { serviceWorker: { controller: null, ready: new Promise(() => {}) } });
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
		vi.advanceTimersByTime(500);
		expect(fetch).toHaveBeenCalledOnce();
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

	test('sends neither clicks nor views without consent', async () => {
		const postMessage = vi.fn();
		vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage } } });
		vi.mocked(miLocalStorage.getItemAsJson).mockReturnValue({ ad_user_data: 'denied' });
		const { usageReport } = await import('@/utility/usage-report.js');
		usageReport(view);
		usageReport(click);
		vi.advanceTimersByTime(2000);
		expect(postMessage).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
	});
});
