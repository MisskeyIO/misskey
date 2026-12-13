/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/vue';
import { nextTick } from 'vue';
import { url as local } from '@@/js/config.js';
import type { ComponentProps } from 'vue-component-type-helpers';
import MkAd from '@/components/global/MkAd.vue';
import { i18n } from '@/i18n.js';
import { instance } from '@/instance.js';
import { prefer } from '@/preferences.js';
import { usageReport } from '@/utility/usage-report.js';
import { requestSensitiveContentConsent, sensitiveContentConsent } from '@/utility/sensitive-content-consent.js';

vi.mock('@@/js/config.js', () => ({ url: 'https://instance.example.test', host: 'instance.example.test' }));
vi.mock('@/instance.js', () => ({ instance: { ads: [] } }));
vi.mock('@/i.js', () => ({ $i: null }));
vi.mock('@/store.js', () => ({ store: { s: { mutedAds: [] }, push: vi.fn() } }));
vi.mock('@/os.js', () => ({ success: vi.fn() }));
vi.mock('@/preferences.js', async () => {
	const { ref } = await import('vue');
	return { prefer: { s: {}, r: { displayOfSensitiveAds: ref('hidden') } } };
});
vi.mock('@/components/MkButton.vue', () => ({ default: { template: '<button type="button"><slot/></button>' } }));
vi.mock('@/components/MkImgWithBlurhash.vue', () => ({ default: { template: '<span/>' } }));
vi.mock('@/utility/usage-report.js', () => ({ usageReport: vi.fn() }));
vi.mock('@/utility/sensitive-content-consent.js', async () => {
	const { ref } = await import('vue');
	return { sensitiveContentConsent: ref<boolean | null>(null), requestSensitiveContentConsent: vi.fn() };
});

type Ad = NonNullable<ComponentProps<typeof MkAd>['specify']>;
const externalUrl = 'https://advertiser.example.test/landing';

function createAd(overrides: Partial<Ad> = {}): Ad {
	return {
		id: 'ad-1',
		url: externalUrl,
		imageUrl: '',
		imageBlurhash: null,
		place: 'horizontal',
		ratio: 1,
		dayOfWeek: 0,
		isSensitive: false,
		...overrides,
	};
}

function renderAd(overrides: Partial<Ad> = {}) {
	return render(MkAd, { props: { specify: createAd(overrides) } });
}

function observeNavigation(link: HTMLElement, type: 'click' | 'auxclick', init: MouseEventInit, clickReports = 1) {
	const beforeNavigation = vi.fn();
	// Observe the report and default action before blocking navigation in the test.
	link.addEventListener(type, event => {
		beforeNavigation(event.defaultPrevented, vi.mocked(usageReport).mock.calls.length);
		event.preventDefault();
	}, { once: true });
	link.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init }));
	expect(beforeNavigation).toHaveBeenCalledExactlyOnceWith(false, clickReports);
}

describe('MkAd link interactions', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		instance.ads.length = 0;
		sensitiveContentConsent.value = null;
		prefer.r.displayOfSensitiveAds.value = 'hidden';
	});

	afterEach(cleanup);

	test.each([
		['same-origin server destination', `${local}/ad-landing?campaign=test#details`, null],
		['same-origin root', `${local}?campaign=test#details`, null],
		['external destination', externalUrl, '_blank'],
		['external host with the same prefix', `${local}.example.test/landing`, '_blank'],
		['different port', `${local}:8443/landing`, '_blank'],
		['invalid URL', 'http://[', '_blank'],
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
		['Command-click', 'click', { button: 0, metaKey: true }, 1],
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
		observeNavigation(link, type, init, clickReports);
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

	test('restores the info button after reducing ad frequency from the keyboard', async () => {
		const { getByRole } = renderAd();
		await fireEvent.click(getByRole('button', { name: i18n.ts.info }), { detail: 0 });
		const reduce = getByRole('button', { name: i18n.ts._ad.reduceFrequencyOfThisAd });
		reduce.focus();
		await fireEvent.click(reduce, { detail: 0 });
		expect(window.document.activeElement).toBe(getByRole('button', { name: i18n.ts.info }));
	});

	test('makes the sensitive ad a reveal button until consent and reports only link activation', async () => {
		vi.mocked(requestSensitiveContentConsent).mockImplementationOnce(async () => {
			sensitiveContentConsent.value = true;
			return true;
		});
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

	test.each([true, false])('cancels the reveal after filtering during consent (restore setting first: %s)', async (restoreFirst) => {
		const consent = Promise.withResolvers<boolean>();
		vi.mocked(requestSensitiveContentConsent).mockReturnValueOnce(consent.promise);
		const { getByRole, queryByRole } = renderAd({ isSensitive: true });
		await fireEvent.click(getByRole('button', { name: new RegExp(i18n.ts.clickToShow) }));
		expect(requestSensitiveContentConsent).toHaveBeenCalledOnce();

		prefer.r.displayOfSensitiveAds.value = 'filtered';
		await nextTick();
		expect(queryByRole('button', { name: new RegExp(i18n.ts.clickToShow) })).toBeNull();
		if (restoreFirst) {
			prefer.r.displayOfSensitiveAds.value = 'hidden';
			await nextTick();
		}
		sensitiveContentConsent.value = true;
		consent.resolve(true);
		await consent.promise;
		await nextTick();
		expect(queryByRole('link')).toBeNull();
		prefer.r.displayOfSensitiveAds.value = 'hidden';
		await waitFor(() => getByRole('button', { name: new RegExp(i18n.ts.clickToShow) }));
		expect(queryByRole('link')).toBeNull();
	});

	test('fills an empty slot after the only available ad becomes eligible', async () => {
		instance.ads.push(createAd({ isSensitive: true }));
		prefer.r.displayOfSensitiveAds.value = 'filtered';
		sensitiveContentConsent.value = true;
		const { queryByRole, findByRole } = render(MkAd);
		expect(queryByRole('link')).toBeNull();
		expect(usageReport).not.toHaveBeenCalled();

		prefer.r.displayOfSensitiveAds.value = 'always';
		const link = await findByRole('link');
		expect(link.getAttribute('href')).toBe(externalUrl);
		expect(usageReport).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ i: 'ad-1', a: 'v' }));
	});

	test.each([
		['hidden', 'always'],
		['always', 'hidden'],
	] as const)('opens the selected ad when the consent dialog changes %s to %s', async (before, after) => {
		prefer.r.displayOfSensitiveAds.value = before;
		vi.mocked(requestSensitiveContentConsent).mockImplementationOnce(async (onDecided) => {
			sensitiveContentConsent.value = true;
			prefer.r.displayOfSensitiveAds.value = after;
			onDecided?.();
			return true;
		});
		const { getByRole, findByRole } = renderAd({ isSensitive: true });
		const reveal = getByRole('button', { name: new RegExp(i18n.ts.clickToShow) });
		reveal.focus();
		await fireEvent.click(reveal, { detail: 0 });
		const link = await findByRole('link');
		await waitFor(() => expect(document.activeElement).toBe(link));
		expect(prefer.r.displayOfSensitiveAds.value).toBe(after);
		if (after === 'hidden') {
			const other = renderAd({ id: 'ad-2', isSensitive: true });
			expect(other.container.querySelector('a')).toBeNull();
			expect(getByRole('button', { name: new RegExp(i18n.ts.clickToShow) })).toBeTruthy();
		}
	});

	test('leaves focus alone when the display setting reveals the ad during the consent prompt', async () => {
		const consent = Promise.withResolvers<boolean>();
		vi.mocked(requestSensitiveContentConsent).mockReturnValueOnce(consent.promise);
		const { getByRole, findByRole } = renderAd({ isSensitive: true });
		await fireEvent.click(getByRole('button', { name: new RegExp(i18n.ts.clickToShow) }));
		prefer.r.displayOfSensitiveAds.value = 'always';
		sensitiveContentConsent.value = true;
		const link = await findByRole('link', { name: i18n.ts.ads });
		const info = getByRole('button', { name: i18n.ts.info });
		info.focus();

		consent.resolve(true);
		await consent.promise;
		await nextTick();
		expect(getByRole('link', { name: i18n.ts.ads })).toBe(link);
		expect(window.document.activeElement).toBe(info);
	});
});
