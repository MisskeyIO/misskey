/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from 'vue';
import { useUploader } from '@/composables/use-uploader.js';

const renderers = vi.hoisted(() => [] as { maxWidth?: number; maxHeight?: number }[]);

vi.mock('@/os.js', () => ({}));
vi.mock('@/i.js', () => {
	const account = { policies: { watermarkAvailable: true, alwaysMarkNsfw: false } };
	return { $i: account, ensureSignin: () => account };
});
vi.mock('@/instance.js', () => ({ instance: { maxFileSize: 1024 * 1024 } }));
vi.mock('@/preferences.js', () => ({ prefer: { s: {
	keepOriginalFilename: true,
	defaultImageCompressionLevel: 2,
	defaultWatermarkPresetId: 'preset',
	watermarkPresets: [{ id: 'preset', name: 'preset', layers: [] }],
} } }));
vi.mock('@/stream.js', () => ({}));
vi.mock('@/utility/drive.js', () => ({ uploadFile: vi.fn(), UploadAbortedError: class extends Error {} }));
vi.mock('@/utility/isWebpSupported.js', () => ({ isWebpSupported: () => false }));
vi.mock('is-file-animated', () => ({ default: async () => false }));
vi.mock('@misskey-dev/browser-image-resizer', () => ({ readAndCompressImage: async () => new Blob(['r'], { type: 'image/jpeg' }) }));
vi.mock('@/utility/watermark/WatermarkRenderer.js', () => ({
	WatermarkRenderer: class {
		constructor(options: { maxWidth?: number; maxHeight?: number }) {
			renderers.push(options);
		}
		async render() {}
		destroy() {}
	},
}));

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	unmount = undefined;
	renderers.length = 0;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('uploader watermark preprocessing', () => {
	test('renders at the compression size and releases the source bitmap before encoding', async () => {
		const bitmap = { width: 4000, height: 3000, close: vi.fn() };
		vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
		const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['rendered'], { type: 'image/png' })));

		let uploader: ReturnType<typeof useUploader> | undefined;
		const app = createApp({
			setup() {
				uploader = useUploader();
				return () => null;
			},
		});
		app.mount(document.createElement('div'));
		unmount = () => app.unmount();
		uploader!.addFiles([new File(['png'], 'image.png', { type: 'image/png' })]);
		const item = uploader!.items.value[0];
		await vi.waitFor(() => expect(item.preprocessing).toBe(false));

		expect(renderers).toHaveLength(1);
		expect(renderers[0]).toMatchObject({ maxWidth: 1500, maxHeight: 1500 });
		expect(toBlob).toHaveBeenCalledOnce();
		expect(bitmap.close.mock.invocationCallOrder[0]).toBeLessThan(toBlob.mock.invocationCallOrder[0]);
	});
});
