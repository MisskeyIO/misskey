/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { defineComponent, h, ref, vShow, withDirectives } from 'vue';
import type { entities } from 'misskey-js';
import MkCwButton from '@/components/MkCwButton.vue';
import MkMediaList from '@/components/MkMediaList.vue';
import { i18n } from '@/i18n.js';

vi.mock('@/i.js', () => ({ $i: null, iAmModerator: false }));
vi.mock('@/os.js', () => ({}));
vi.mock('@/instance.js', () => ({ instance: {} }));
vi.mock('@/utility/please-login.js', () => ({ pleaseLogin: vi.fn() }));
vi.mock('@/utility/sensitive-content-consent.js', async () => ({
	sensitiveContentConsent: (await import('vue')).ref(null),
	requestSensitiveContentConsent: vi.fn(),
}));
vi.mock('@/preferences.js', () => ({
	prefer: {
		s: {
			animation: false,
			dataSaver: { media: false },
			enableHighQualityImagePlaceholders: true,
			nsfw: 'respect',
		},
	},
}));
vi.mock('buraha', () => ({ render: vi.fn() }));

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const file: entities.DriveFile = {
	id: 'file-1',
	createdAt: '2026-01-01T00:00:00Z',
	name: 'photo.jpg',
	type: 'image/jpeg',
	md5: '00000000000000000000000000000000',
	size: 100,
	isSensitive: true,
	blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
	properties: { width: 1600, height: 800 },
	url: 'https://example.test/photo.jpg',
	thumbnailUrl: 'https://example.test/thumbnail.jpg',
	comment: null,
	folderId: null,
	userId: 'user-1',
};

test.each([1, 4])('CWを開くとセンシティブ画像%d枚の警告とBlurHashが表示される', async (count) => {
	const fillRect = vi.fn();
	const context: Partial<CanvasRenderingContext2D> = {
		beginPath: vi.fn(),
		fillRect,
		drawImage: vi.fn(),
	};
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as CanvasRenderingContext2D);

	const files = Array.from({ length: count }, (_, index) => ({ ...file, id: `file-${index + 1}` }));
	const { getByTestId, getByText, queryAllByText } = render(defineComponent({
		setup() {
			const showContent = ref(false);
			return () => [
				h(MkCwButton, {
					modelValue: showContent.value,
					'onUpdate:modelValue': (value: boolean) => { showContent.value = value; },
					text: 'Note text',
					files,
				}),
				withDirectives(h('div', { 'data-testid': 'cw-content' }, [
					h(MkMediaList, { mediaList: files }),
				]), [[vShow, showContent.value]]),
			];
		},
	}), { global: { stubs: { MkButton: { template: '<button><slot/></button>' } } } });

	const cwBody = getByTestId('cw-content');
	expect(cwBody.style.display).toBe('none');

	await fireEvent.click(getByText(i18n.ts._cw.show));

	expect(cwBody.style.display).toBe('');
	expect(queryAllByText(i18n.ts.sensitive)).toHaveLength(count);
	expect(queryAllByText(i18n.ts.clickToShow)).toHaveLength(count);
	expect(cwBody.querySelector('img[src]')).toBeNull();

	const canvases = [...cwBody.querySelectorAll('canvas')];
	expect(canvases).toHaveLength(count);
	for (const canvas of canvases) {
		expect([canvas.width, canvas.height]).toEqual([128, 64]);
		expect(canvas.style.display).toBe('');
	}
	expect(fillRect.mock.calls).toEqual(Array.from({ length: count }, () => [0, 0, 128, 64]));
});
