/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { h, nextTick, ref, TransitionGroup } from 'vue';
import MkBlurhash from '@/components/MkBlurhash.vue';
import MkImgWithBlurhash from '@/components/MkImgWithBlurhash.vue';
import { BlurhashDecoder, handleBlurhashDecodeRequest } from '@/utility/draw-blurhash.js';
import type { BlurhashDecodeRequest, BlurhashWorkerPort } from '@/utility/draw-blurhash.js';

// Synthetic single-component hashes for black and blue.
const blackHash = '000000';
const blueHash = '00001A';

const postMessage = vi.fn<(request: BlurhashDecodeRequest) => void>();
const worker: BlurhashWorkerPort = {
	postMessage,
	onmessage: null,
	onerror: null,
	onmessageerror: null,
	terminate: vi.fn(),
};

vi.mock(import('@/utility/draw-blurhash.js'), async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		BlurhashDecoder: class extends actual.BlurhashDecoder {
			constructor() {
				super(() => worker);
			}
		},
	};
});

const context = {
	canvas: document.createElement('canvas'),
	beginPath: vi.fn(),
	fillRect: vi.fn(),
	fillStyle: '',
	putImageData: vi.fn(),
	drawImage: vi.fn(),
};

beforeEach(() => {
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as Partial<CanvasRenderingContext2D> as CanvasRenderingContext2D);
	vi.spyOn(HTMLImageElement.prototype, 'currentSrc', 'get').mockImplementation(function (this: HTMLImageElement) {
		return this.src;
	});
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

function respondToDecode(request: BlurhashDecodeRequest) {
	const response = handleBlurhashDecodeRequest(request);
	if (response == null) throw new Error('Expected a valid BlurHash request');
	worker.onmessage?.(new MessageEvent('message', { data: response }));
}

function getCanvas(container: Element) {
	const canvas = container.querySelector('canvas');
	if (canvas == null) throw new Error('Expected a BlurHash canvas');
	return canvas;
}

test('releases loaded placeholders across a list and skips late canvas draws', async () => {
	const count = 128;
	const cancel = vi.spyOn(BlurhashDecoder.prototype, 'cancel');
	const { container } = render({
		render: () => Array.from({ length: count }, (_, index) => h(MkImgWithBlurhash, {
			key: index,
			src: '/dummy.png',
			hash: blackHash,
			width: 200,
			height: 100,
		})),
	});
	const canvases = [...container.querySelectorAll('canvas')];
	const images = [...container.querySelectorAll('img')];
	const requests = postMessage.mock.calls.map(([request]) => request);
	expect(canvases).toHaveLength(count);
	expect(images).toHaveLength(count);
	expect(requests).toHaveLength(count);
	expect(canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0)).toBe(4 * 1024 * 1024);

	requests.slice(0, count / 2).forEach(respondToDecode);
	expect(context.drawImage).toHaveBeenCalledTimes(count / 2);
	images.forEach(image => image.dispatchEvent(new Event('load')));
	await vi.waitFor(() => expect(canvases.every(canvas => canvas.style.display === 'none')).toBe(true));
	expect(images.every(image => image.style.display !== 'none')).toBe(true);
	requests.slice(count / 2).forEach(respondToDecode);

	expect({
		rgbaByteCapacity: canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0),
		draws: context.drawImage.mock.calls.length,
	}).toEqual({ rgbaByteCapacity: 0, draws: count / 2 });
	expect(new Set(cancel.mock.calls.flat())).toEqual(new Set(requests.map(request => request.id)));
});

test('skips hidden updates and paints the current average colour and aspect ratio on reveal', async () => {
	const { container, rerender } = render(MkBlurhash, { props: { blurhash: blackHash, show: false } });
	const canvas = getCanvas(container);

	await rerender({ blurhash: blueHash, width: 100, height: 200, onlyAvgColor: true });
	expect([canvas.width, canvas.height]).toEqual([0, 0]);
	expect(context.fillRect).not.toHaveBeenCalled();
	expect(postMessage).not.toHaveBeenCalled();

	await rerender({ show: true });
	expect([canvas.width, canvas.height]).toEqual([64, 128]);
	expect(context.fillStyle).toBe('#00005d');
	expect(context.fillRect).toHaveBeenLastCalledWith(0, 0, 64, 128);
	expect(postMessage).not.toHaveBeenCalled();

	await rerender({ onlyAvgColor: false });
	expect(postMessage).toHaveBeenCalledOnce();
	expect(context.drawImage).not.toHaveBeenCalled();
	respondToDecode(postMessage.mock.calls[0][0]);
	expect(context.drawImage).toHaveBeenLastCalledWith(context.canvas, 0, 0, 64, 128);
});

test('redraws the placeholder for a replacement image and keeps it on load error', async () => {
	const { container, emitted, rerender } = render(MkImgWithBlurhash, { props: { src: '/first.png', hash: blackHash } });
	const canvas = getCanvas(container);
	const image = container.querySelector('img');
	if (image == null) throw new Error('Expected an image');

	await fireEvent.load(image);
	await vi.waitFor(() => expect(canvas.style.display).toBe('none'));
	await rerender({ src: '/second.png', hash: blueHash, width: 200, height: 100 });
	expect(canvas.style.display).not.toBe('none');
	expect(image.style.display).toBe('none');
	expect(context.fillStyle).toBe('#00005d');
	expect(context.fillRect).toHaveBeenLastCalledWith(0, 0, 128, 64);

	expect(postMessage).toHaveBeenCalledTimes(2);
	const [[original], [replacement]] = postMessage.mock.calls;
	respondToDecode(original);
	expect(context.drawImage).not.toHaveBeenCalled();
	await fireEvent.error(image);
	expect(emitted('error')).toHaveLength(1);
	expect(canvas.style.display).not.toBe('none');
	respondToDecode(replacement);
	expect(context.drawImage).toHaveBeenLastCalledWith(context.canvas, 0, 0, 128, 64);
});

test('shows a forced average colour immediately and decodes the blur when requested', async () => {
	const { container, rerender } = render(MkImgWithBlurhash, {
		props: { src: '/dummy.png', hash: blueHash, onlyAvgColor: true, width: 100, height: 200 },
	});
	const canvas = getCanvas(container);
	const image = container.querySelector('img');
	if (image == null) throw new Error('Expected an image');

	await fireEvent.load(image);
	expect(image.style.display).not.toBe('none');
	expect([canvas.width, canvas.height]).toEqual([0, 0]);

	await rerender({ forceBlurhash: true });
	expect(image.style.display).toBe('none');
	expect(canvas.style.display).not.toBe('none');
	expect(context.fillStyle).toBe('#00005d');
	expect(context.fillRect).toHaveBeenLastCalledWith(0, 0, 64, 128);
	expect(postMessage).not.toHaveBeenCalled();

	await rerender({ onlyAvgColor: false });
	expect(postMessage).toHaveBeenCalledOnce();
	respondToDecode(postMessage.mock.calls[0][0]);
	expect(context.drawImage).toHaveBeenLastCalledWith(context.canvas, 0, 0, 64, 128);
});

test('preserves the painted canvas throughout leave and when leave is reversed', async () => {
	const show = ref(true);
	let finishLeave: (() => void) | undefined;
	const { container } = render({
		render: () => h(TransitionGroup, {
			css: false,
			onLeave: (_element: Element, done: () => void) => { finishLeave = done; },
		}, () => h(MkBlurhash, { key: 'canvas', blurhash: blackHash, show: show.value })),
	}, { global: { stubs: { TransitionGroup: false } } });
	const canvas = getCanvas(container);
	respondToDecode(postMessage.mock.calls[0][0]);

	show.value = false;
	await nextTick();
	expect(finishLeave).toBeTypeOf('function');
	expect(canvas.style.display).not.toBe('none');
	expect([canvas.width, canvas.height]).toEqual([64, 64]);

	show.value = true;
	await nextTick();
	expect(canvas.style.display).not.toBe('none');
	expect(context.fillRect).toHaveBeenCalledOnce();
	expect(context.drawImage).toHaveBeenCalledOnce();
	expect(postMessage).toHaveBeenCalledOnce();

	show.value = false;
	await nextTick();
	finishLeave?.();
	await vi.waitFor(() => expect([canvas.width, canvas.height]).toEqual([0, 0]));
});
