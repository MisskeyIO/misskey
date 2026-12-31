/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ref } from 'vue';
import { useRecapBanner } from '@/composables/use-recap-banner.js';

const { site, account, time } = vi.hoisted(() => ({
	site: { url: 'https://misskey.io' },
	account: vi.fn(),
	time: vi.fn(),
}));

vi.mock('@@/js/config.js', () => ({ get url() { return site.url; } }));
vi.mock('@/i.js', () => ({ get $i() { return account(); } }));
vi.mock('@/composables/use-lowres-time.js', () => ({ useLowresTime: time }));

const start = Date.parse('2026-12-31T00:00:00+09:00');
const end = Date.parse('2027-03-01T00:00:00+09:00');
const meta = document.createElement('meta');

beforeEach(() => {
	site.url = 'https://misskey.io';
	meta.name = 'misskey:recap:2026';
	meta.content = `${start}/${end}`;
	document.head.appendChild(meta);
	account.mockReturnValue({ host: null });
	time.mockReturnValue(ref(start));
});

afterEach(() => {
	meta.remove();
	vi.clearAllMocks();
});

describe('recap navigation', () => {
	test('follows the JST campaign window across midnight in an open tab', () => {
		const now = ref(start - 1);
		time.mockReturnValue(now);
		const shown = useRecapBanner();
		expect(shown.value).toBe(false);
		now.value = start;
		expect(shown.value).toBe(true);
		now.value = end - 1;
		expect(shown.value).toBe(true);
		now.value = end;
		expect(shown.value).toBe(false);
	});

	test('follows the server window when it is shorter than the campaign', () => {
		meta.content = `${start + 1}/${end - 1}`;
		const now = ref(start);
		time.mockReturnValue(now);
		const shown = useRecapBanner();
		expect(shown.value).toBe(false);
		now.value++;
		expect(shown.value).toBe(true);
		now.value = end - 1;
		expect(shown.value).toBe(false);
	});

	test('hides the link on other instances and without a valid public window', () => {
		site.url = 'https://example.test';
		expect(useRecapBanner().value).toBe(false);
		site.url = 'https://misskey.io';
		meta.content = 'invalid';
		expect(useRecapBanner().value).toBe(false);
		meta.remove();
		expect(useRecapBanner().value).toBe(false);
	});

	test.each([null, { isBot: true }, { isSuspended: true }, { isDeleted: true }, { movedTo: 'user-2' }, { host: 'example.test' }])('hides the link for ineligible accounts (%j)', me => {
		account.mockReturnValue(me);
		expect(useRecapBanner().value).toBe(false);
	});
});
