/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import MkImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';

const firstSrc = '/first.png';
const nextSrc = '/next.png';

function renderImage(props: { src: string; forceBlurhash?: boolean; }) {
	const view = render(MkImgWithBlurhash, { props });
	const image = view.container.querySelector('img');
	const placeholder = view.container.querySelector('canvas');
	if (image == null || placeholder == null) throw new Error('expected an image and a placeholder');
	return { ...view, image, placeholder };
}

describe('MkImgWithBlurhash', () => {
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	test('shows a loaded image without relying on an explicit decode', async () => {
		const decode = vi.spyOn(HTMLImageElement.prototype, 'decode').mockRejectedValue(new DOMException('Decode failed', 'EncodingError'));
		const { image, placeholder } = renderImage({ src: firstSrc });
		vi.spyOn(image, 'currentSrc', 'get').mockReturnValue(image.src);
		expect(image.style.display).toBe('none');

		await fireEvent.load(image);

		expect(image.style.display).not.toBe('none');
		expect(placeholder.style.display).toBe('none');
		expect(decode).not.toHaveBeenCalled();
	});

	test('keeps the placeholder and reports a failed load, then displays the next source', async () => {
		const { image, placeholder, emitted, rerender } = renderImage({ src: firstSrc });
		const currentSrc = vi.spyOn(image, 'currentSrc', 'get').mockReturnValue(image.src);
		await fireEvent.load(image);
		expect(image.style.display).not.toBe('none');

		await rerender({ src: '/broken.png' });
		expect(image.style.display).toBe('none');

		await fireEvent.error(image);

		expect(emitted('error')).toHaveLength(1);
		expect(image.style.display).toBe('none');
		expect(placeholder.style.display).not.toBe('none');

		await rerender({ src: nextSrc });
		currentSrc.mockReturnValue(image.src);
		await fireEvent.load(image);

		expect(image.style.display).not.toBe('none');
		expect(placeholder.style.display).toBe('none');
	});

	test('ignores a stale load when a source is cleared or replaced', async () => {
		const { image, placeholder, emitted, rerender } = renderImage({ src: firstSrc });
		const currentSrc = vi.spyOn(image, 'currentSrc', 'get').mockReturnValue(image.src);
		await fireEvent.load(image);
		expect(image.style.display).not.toBe('none');

		await rerender({ src: null });
		expect(image.getAttribute('src')).toBeNull();
		await fireEvent.error(image);
		expect(emitted('error')).toBeUndefined();
		await fireEvent.load(image);
		expect(image.style.display).toBe('none');

		await rerender({ src: nextSrc });
		await fireEvent.load(image);
		expect(image.style.display).toBe('none');
		expect(placeholder.style.display).not.toBe('none');

		currentSrc.mockReturnValue(image.src);
		await fireEvent.load(image);
		expect(image.style.display).not.toBe('none');
	});

	test('preserves a forced placeholder while the same source finishes loading', async () => {
		const { image, placeholder, rerender } = renderImage({ src: firstSrc, forceBlurhash: true });
		vi.spyOn(image, 'currentSrc', 'get').mockReturnValue(image.src);
		await fireEvent.load(image);
		expect(image.style.display).toBe('none');
		expect(placeholder.style.display).not.toBe('none');

		await rerender({ forceBlurhash: false });
		expect(image.style.display).not.toBe('none');
	});
});
