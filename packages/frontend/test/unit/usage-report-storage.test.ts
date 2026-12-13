/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { miLocalStorage } from '@/local-storage.js';
import { usageReport } from '@/utility/usage-report.js';

vi.mock('@/instance.js', () => ({ instance: { googleAnalyticsId: 'test' } }));
vi.mock('@/utility/misskey-api.js', () => ({ generateClientTransactionId: () => 'test' }));

const view = { t: 1, e: 'a', i: 'ad-1', a: 'v' };
const click = { ...view, t: 2, a: 'c' };
const granted = { ad_user_data: 'granted' };
const denied = { ad_user_data: 'denied' };

function notifyStorageChange(key: string | null, newValue: string | null, storageArea = window.localStorage) {
	window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea }));
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
	miLocalStorage.setItemAsJson('gtagConsent', granted);
});

afterEach(() => {
	miLocalStorage.removeItem('gtagConsent');
	vi.runOnlyPendingTimers();
	vi.useRealTimers();
});

afterAll(() => {
	vi.unstubAllGlobals();
});

test.each([
	{ change: 'same-tab denial', withdraw: () => miLocalStorage.setItemAsJson('gtagConsent', denied) },
	{ change: 'same-tab deletion', withdraw: () => miLocalStorage.removeItem('gtagConsent') },
	{ change: 'invalid saved consent', withdraw: () => miLocalStorage.setItem('gtagConsent', '{') },
	{ change: 'other-tab denial', withdraw: () => notifyStorageChange('gtagConsent', JSON.stringify(denied)) },
	{ change: 'other-tab deletion', withdraw: () => notifyStorageChange('gtagConsent', null) },
	{ change: 'other-tab clear', withdraw: () => notifyStorageChange(null, null) },
])('discards buffered views immediately on $change', ({ withdraw }) => {
	const postMessage = vi.fn();
	vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage } } });
	usageReport(view);
	expect(vi.getTimerCount()).toBe(1);

	// An other-tab notification can arrive after storage already contains the regrant.
	withdraw();
	const timersAfterWithdrawal = vi.getTimerCount();
	miLocalStorage.setItemAsJson('gtagConsent', granted);
	usageReport(click);
	expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'usage-report', payload: [click] });
	expect(timersAfterWithdrawal).toBe(0);
	vi.advanceTimersByTime(1000);
	expect(postMessage).toHaveBeenCalledOnce();
	expect(fetch).not.toHaveBeenCalled();
});

test.each(['active', 'inactive', 'rejected'] as const)('discards withdrawn reports awaiting service worker readiness (%s)', async outcome => {
	const postMessage = vi.fn();
	const ready = Promise.withResolvers<{ active: { postMessage: typeof postMessage } | null }>();
	vi.stubGlobal('navigator', { serviceWorker: { controller: null, ready: ready.promise } });
	usageReport(view);
	vi.advanceTimersByTime(1000);
	expect(postMessage).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();

	miLocalStorage.setItemAsJson('gtagConsent', denied);
	miLocalStorage.setItemAsJson('gtagConsent', granted);
	const laterView = { ...view, t: 3 };
	usageReport(laterView);
	vi.advanceTimersByTime(1000);
	if (outcome === 'rejected') {
		ready.reject(new Error('Service worker unavailable'));
	} else {
		ready.resolve({ active: outcome === 'active' ? { postMessage } : null });
	}
	await vi.advanceTimersByTimeAsync(0);

	if (outcome === 'active') {
		expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'usage-report', payload: [laterView] });
		expect(fetch).not.toHaveBeenCalled();
	} else {
		expect(postMessage).not.toHaveBeenCalled();
		expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/usage', expect.objectContaining({
			body: JSON.stringify([laterView]),
		}));
	}
});

test('discards a report awaiting readiness when another tab deletes consent', async () => {
	const postMessage = vi.fn();
	const ready = Promise.withResolvers<{ active: { postMessage: typeof postMessage } }>();
	vi.stubGlobal('navigator', { serviceWorker: { controller: null, ready: ready.promise } });
	usageReport(view);
	vi.advanceTimersByTime(1000);
	expect(postMessage).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();

	notifyStorageChange('gtagConsent', null);
	ready.resolve({ active: { postMessage } });
	await vi.advanceTimersByTimeAsync(0);
	expect(postMessage).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});

test('keeps buffered views when ad data consent remains granted', () => {
	const postMessage = vi.fn();
	vi.stubGlobal('navigator', { serviceWorker: { controller: { postMessage } } });
	usageReport(view);

	miLocalStorage.setItemAsJson('gtagConsent', { ...granted, analytics_storage: 'denied' });
	notifyStorageChange('lang', null);
	notifyStorageChange('gtagConsent', null, window.sessionStorage);
	usageReport(click);
	expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'usage-report', payload: [view, click] });
	expect(fetch).not.toHaveBeenCalled();
});
