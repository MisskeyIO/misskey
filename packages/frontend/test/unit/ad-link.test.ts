/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { url as local } from '@@/js/config.js';
import type { ComponentProps } from 'vue-component-type-helpers';
import MkAd from '@/components/global/MkAd.vue';
import { i18n } from '@/i18n.js';
import { usageReport } from '@/utility/usage-report.js';
import { requestSensitiveContentConsent, sensitiveContentConsent } from '@/utility/sensitive-content-consent.js';

vi.mock('@@/js/config.js', () => ({ url: 'https://instance.example.test', host: 'instance.example.test' }));
vi.mock('@/instance.js', () => ({ instance: { ads: [] } }));
vi.mock('@/i.js', () => ({ $i: null }));
vi.mock('@/store.js', () => ({ store: { s: { mutedAds: [] } } }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/preferences.js', () => ({ prefer: { s: { displayOfSensitiveAds: 'hidden' } } }));
vi.mock('@/components/MkButton.vue', () => ({ default: { template: '<button type="button"><slot/></button>' } }));
vi.mock('@/components/MkImgWithBlurhash.vue', () => ({ default: { template: '<span/>' } }));
vi.mock('@/utility/usage-report.js', () => ({ usageReport: vi.fn() }));
vi.mock('@/utility/sensitive-content-consent.js', async () => {
	const { ref } = await import('vue');
	return { sensitiveContentConsent: ref<boolean | null>(null), requestSensitiveContentConsent: vi.fn() };
});

type Ad = NonNullable<ComponentProps<typeof MkAd>['specify']>;
const externalUrl = 'https://advertiser.example.test/landing';

function renderAd(overrides: Partial<Ad> = {}) {
	return render(MkAd, {
		props: {
			specify: {
				id: 'ad-1',
				url: externalUrl,
				imageUrl: '',
				imageBlurhash: null,
				place: 'horizontal',
				ratio: 1,
				dayOfWeek: 0,
				isSensitive: false,
				...overrides,
			},
		},
	});
}

function observeNavigation(link: HTMLElement, type: 'click' | 'auxclick', init: MouseEventInit) {
	const preventedByApp = vi.fn();
	// Inspect the application's event handling before blocking all test navigation.
	link.addEventListener(type, event => {
		preventedByApp(event.defaultPrevented);
		event.preventDefault();
	}, { once: true });
	link.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
	expect(preventedByApp).toHaveBeenCalledExactlyOnceWith(false);
}

describe('MkAd link interactions', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		sensitiveContentConsent.value = null;
	});

	afterEach(cleanup);

	test.each([
		['same-origin server destination', `${local}/ad-landing?campaign=test#details`, null],
		['same-origin root', `${local}?campaign=test#details`, null],
		['external destination', externalUrl, '_blank'],
		['external host with the same prefix', `${local}.example.test/landing`, '_blank'],
	])('preserves the full URL and target of %s', (_label, url, target) => {
		const { getByRole } = renderAd({ url });
		const link = getByRole('link', { name: i18n.ts.ads });
		expect(link.tagName).toBe('A');
		expect(link.getAttribute('href')).toBe(url);
		expect(link.getAttribute('target')).toBe(target);
		expect(link.getAttribute('rel')).toBe(target === '_blank' ? 'nofollow noopener' : null);
	});

	test.each([
		['primary click', 'click', { button: 0, detail: 1 }, 1],
		['keyboard activation', 'click', { button: 0, detail: 0 }, 1],
		['Ctrl-click', 'click', { button: 0, ctrlKey: true }, 1],
		['Shift-click', 'click', { button: 0, shiftKey: true }, 1],
		['middle click', 'auxclick', { button: 1 }, 0],
	] as const)('leaves %s to the browser and preserves legacy click reporting', (_label, type, init, clickReports) => {
		const { getByRole } = renderAd({ url: `${local}/ad-landing` });
		const link = getByRole('link', { name: i18n.ts.ads });
		expect(link.tabIndex).toBe(0);
		link.focus();
		expect(window.document.activeElement).toBe(link);
		expect(usageReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ e: 'a', i: 'ad-1', a: 'v' }));
		vi.mocked(usageReport).mockClear();
		observeNavigation(link, type, init);
		expect(usageReport).toHaveBeenCalledTimes(clickReports);
		if (clickReports) {
			expect(usageReport).toHaveBeenCalledWith(expect.objectContaining({ e: 'a', i: 'ad-1', a: 'c' }));
		}
	});

	test('keeps the info button outside the link and restores focus when returning', async () => {
		const { getByRole, queryByRole } = renderAd();
		const link = getByRole('link');
		const info = getByRole('button', { name: i18n.ts.info });
		expect(link.contains(info)).toBe(false);
		vi.mocked(usageReport).mockClear();

		info.focus();
		await fireEvent.click(info, { detail: 0 });
		expect(queryByRole('link')).toBeNull();
		expect(getByRole('button', { name: i18n.ts._ad.reduceFrequencyOfThisAd })).toBeTruthy();
		const back = getByRole('button', { name: i18n.ts._ad.back });
		expect(window.document.activeElement).toBe(back);

		await fireEvent.click(back, { detail: 0 });
		expect(getByRole('link').getAttribute('href')).toBe(externalUrl);
		expect(window.document.activeElement).toBe(getByRole('button', { name: i18n.ts.info }));
		expect(usageReport).not.toHaveBeenCalled();
	});

	test('makes the sensitive ad a reveal button until consent and reports only link activation', async () => {
		vi.mocked(requestSensitiveContentConsent).mockResolvedValue(true);
		const { getByRole, queryByRole } = renderAd({ isSensitive: true });
		expect(queryByRole('link')).toBeNull();
		vi.mocked(usageReport).mockClear();
		const reveal = getByRole('button', { name: new RegExp(i18n.ts.clickToShow) });
		reveal.focus();

		await fireEvent.click(reveal, { detail: 0 });
		expect(requestSensitiveContentConsent).toHaveBeenCalledOnce();
		expect(usageReport).not.toHaveBeenCalled();
		const link = getByRole('link');
		expect(link.getAttribute('href')).toBe(externalUrl);
		await waitFor(() => expect(window.document.activeElement).toBe(link));
		observeNavigation(link, 'click', { button: 0 });
		expect(usageReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ e: 'a', i: 'ad-1', a: 'c' }));
	});
});
