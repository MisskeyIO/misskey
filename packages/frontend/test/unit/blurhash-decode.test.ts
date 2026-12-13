/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render } from '@testing-library/vue';
import MkBlurhash from '@/components/MkBlurhash.vue';
import {
	BLURHASH_DECODE_SIZE,
	BlurhashDecoder,
	decodeBlurhash,
	handleBlurhashDecodeRequest,
} from '@/utility/draw-blurhash.js';
import type { BlurhashDecodeRequest, BlurhashDecodeResponse, BlurhashWorkerPort } from '@/utility/draw-blurhash.js';

const BASE83_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

function encodeBase83(value: number, length: number): string {
	let result = '';
	for (let i = 1; i <= length; i++) {
		result += BASE83_DIGITS[Math.floor(value / 83 ** (length - i)) % 83];
	}
	return result;
}

/** 量子化済みの値から BlurHash 文字列を組み立てる。ac の各要素は 0-18 (9 が 0) */
function buildHash(cols: number, rows: number, dc: number, ac: [number, number, number][], quantizedMaximum = 82): string {
	return encodeBase83((cols - 1) + (rows - 1) * 9, 1)
		+ encodeBase83(quantizedMaximum, 1)
		+ encodeBase83(dc, 4)
		+ ac.map(([r, g, b]) => encodeBase83(r * 361 + g * 19 + b, 2)).join('');
}

function pixelAt(pixels: Uint8ClampedArray, width: number, x: number, y: number): [number, number, number, number] {
	const offset = (y * width + x) * 4;
	return [pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]];
}

describe('decodeBlurhash', () => {
	test('decodes a real BlurHash into an opaque RGBA image of the requested size', () => {
		const pixels = decodeBlurhash('LEHV6nWB2yk8pyo0adR*.7kCMdnj', 32, 16);

		expect(pixels).not.toBeNull();
		expect(pixels).toHaveLength(32 * 16 * 4);
		for (let i = 3; i < (pixels?.length ?? 0); i += 4) {
			expect(pixels?.[i]).toBe(255);
		}
		expect(decodeBlurhash('LEHV6nWB2yk8pyo0adR*.7kCMdnj', 32, 16)).toEqual(pixels);
	});

	test('renders a hash with only the DC component as its average colour everywhere', () => {
		const pixels = decodeBlurhash(buildHash(1, 1, 0x3366cc, []), 8, 8);

		expect(pixels).not.toBeNull();
		for (let y = 0; y < 8; y++) {
			for (let x = 0; x < 8; x++) {
				expect(pixelAt(pixels ?? new Uint8ClampedArray(), 8, x, y)).toEqual([0x33, 0x66, 0xcc, 255]);
			}
		}
	});

	test('places a horizontal component on the left and a vertical component on the top', () => {
		const gray = 0x808080;
		const horizontal = decodeBlurhash(buildHash(2, 1, gray, [[18, 9, 9]]), 16, 16);
		const vertical = decodeBlurhash(buildHash(1, 2, gray, [[18, 9, 9]]), 16, 16);
		if (horizontal == null || vertical == null) throw new Error('valid hashes must decode');

		const [leftRed] = pixelAt(horizontal, 16, 0, 8);
		const [rightRed] = pixelAt(horizontal, 16, 15, 8);
		expect(leftRed).toBeGreaterThan(rightRed);
		expect(pixelAt(horizontal, 16, 0, 0)).toEqual(pixelAt(horizontal, 16, 0, 15));

		const [topRed] = pixelAt(vertical, 16, 8, 0);
		const [bottomRed] = pixelAt(vertical, 16, 8, 15);
		expect(topRed).toBeGreaterThan(bottomRed);
		expect(pixelAt(vertical, 16, 0, 0)).toEqual(pixelAt(vertical, 16, 15, 0));
	});

	test.each([
		['empty', ''],
		['too short', 'LEHV6'],
		['length that does not match the component count', 'LEHV6nWB2yk8pyo0adR*.7kCMdn'],
		['character outside base83', 'LEHV6nWB2yk8pyo0adR*.7kCMd!j'],
	])('returns null instead of throwing for a %s hash', (_, hash) => {
		expect(decodeBlurhash(hash, BLURHASH_DECODE_SIZE, BLURHASH_DECODE_SIZE)).toBeNull();
	});
});

describe('handleBlurhashDecodeRequest', () => {
	test('decodes a valid request at the worker resolution', () => {
		const response = handleBlurhashDecodeRequest({ id: 'view-1', requestId: 1, hash: '000000' });

		expect(response?.id).toBe('view-1');
		expect(response?.requestId).toBe(1);
		expect(response?.hash).toBe('000000');
		expect(response?.pixels).toHaveLength(BLURHASH_DECODE_SIZE * BLURHASH_DECODE_SIZE * 4);
	});

	test('answers an invalid hash with null pixels', () => {
		expect(handleBlurhashDecodeRequest({ id: 'view-1', requestId: 1, hash: '!' })).toEqual({
			id: 'view-1', requestId: 1, hash: '!', pixels: null,
		});
	});

	test.each([
		null,
		'hash',
		{ id: 1, requestId: 1, hash: '000000' },
		{ id: 'view-1', requestId: '1', hash: '000000' },
		{ id: 'view-1', requestId: 1 },
	])('ignores malformed message %j', (data) => {
		expect(handleBlurhashDecodeRequest(data)).toBeNull();
	});
});

class FakeWorker implements BlurhashWorkerPort {
	public onmessage: ((event: MessageEvent<BlurhashDecodeResponse>) => void) | null = null;
	public onerror: ((event: ErrorEvent) => void) | null = null;
	public onmessageerror: ((event: MessageEvent) => void) | null = null;
	public readonly terminate = vi.fn();
	public readonly requests: BlurhashDecodeRequest[] = [];

	public postMessage(message: BlurhashDecodeRequest): void {
		this.requests.push(message);
	}

	/** 受け取ったリクエストを本物の Worker と同じ処理で返す */
	public respond(request: BlurhashDecodeRequest): void {
		const response = handleBlurhashDecodeRequest(request);
		if (response == null) throw new Error('request must be valid');
		this.onmessage?.(new MessageEvent('message', { data: response }));
	}
}

describe('BlurhashDecoder', () => {
	const hash = buildHash(2, 1, 0x808080, [[18, 9, 9]]);

	test('shares one lazily created worker and routes each response only to its view', () => {
		const worker = new FakeWorker();
		const createWorker = vi.fn(() => worker);
		const decoder = new BlurhashDecoder(createWorker);
		expect(createWorker).not.toHaveBeenCalled();

		const first = vi.fn();
		const second = vi.fn();
		decoder.decode('view-1', hash, first);
		decoder.decode('view-2', hash, second);
		expect(createWorker).toHaveBeenCalledOnce();
		expect(worker.requests).toEqual([{ id: 'view-1', requestId: 1, hash }, { id: 'view-2', requestId: 2, hash }]);

		worker.respond(worker.requests[1]);
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledOnce();
		expect(second.mock.calls[0][0]).toBe(hash);
		expect(second.mock.calls[0][1]).toHaveLength(BLURHASH_DECODE_SIZE * BLURHASH_DECODE_SIZE * 4);
	});

	test('drops a response that arrives after its view was cancelled', () => {
		const worker = new FakeWorker();
		const decoder = new BlurhashDecoder(() => worker);
		const callback = vi.fn();

		decoder.decode('view-1', hash, callback);
		decoder.cancel('view-1');
		worker.respond(worker.requests[0]);

		expect(callback).not.toHaveBeenCalled();
	});

	test('only delivers the latest request for a view', () => {
		const worker = new FakeWorker();
		const decoder = new BlurhashDecoder(() => worker);
		const callback = vi.fn();
		const nextHash = buildHash(1, 1, 0x3366cc, []);

		decoder.decode('view-1', hash, callback);
		decoder.decode('view-1', nextHash, callback);
		worker.respond(worker.requests[0]);
		worker.respond(worker.requests[1]);

		expect(callback.mock.calls.map(([decodedHash]) => decodedHash)).toEqual([nextHash]);
	});

	test('ignores a cancelled response even if the same view asks for the same hash again', () => {
		const worker = new FakeWorker();
		const decoder = new BlurhashDecoder(() => worker);
		const cancelled = vi.fn();
		const latest = vi.fn();

		decoder.decode('view-1', hash, cancelled);
		decoder.cancel('view-1');
		decoder.decode('view-1', hash, latest);
		worker.respond(worker.requests[0]);
		expect(latest).not.toHaveBeenCalled();

		worker.respond(worker.requests[1]);
		expect(cancelled).not.toHaveBeenCalled();
		expect(latest).toHaveBeenCalledOnce();
	});

	test.each([hash, '!'])('releases the callback once the worker answers %s', (requestedHash) => {
		const worker = new FakeWorker();
		const decoder = new BlurhashDecoder(() => worker);
		const callback = vi.fn();

		decoder.decode('view-1', requestedHash, callback);
		worker.respond(worker.requests[0]);
		worker.respond(worker.requests[0]);

		expect(callback).toHaveBeenCalledOnce();
	});

	test.each(['error', 'messageerror'] as const)('releases a worker and pending callbacks on %s, then decodes the next request', (event) => {
		const brokenWorker = new FakeWorker();
		const nextWorker = new FakeWorker();
		const createWorker = vi.fn().mockReturnValueOnce(brokenWorker).mockReturnValueOnce(nextWorker);
		const decoder = new BlurhashDecoder(createWorker);
		const failed = vi.fn();
		const next = vi.fn();

		decoder.decode('view-1', hash, failed);
		const lateMessageHandler = brokenWorker.onmessage;
		if (event === 'error') {
			brokenWorker.onerror?.(new ErrorEvent('error'));
		} else {
			brokenWorker.onmessageerror?.(new MessageEvent('messageerror'));
		}
		expect(brokenWorker.terminate).toHaveBeenCalledOnce();
		expect(brokenWorker.onmessage).toBeNull();
		expect(brokenWorker.onerror).toBeNull();
		expect(brokenWorker.onmessageerror).toBeNull();

		const staleResponse = handleBlurhashDecodeRequest(brokenWorker.requests[0]);
		if (staleResponse == null) throw new Error('request must be valid');
		lateMessageHandler?.(new MessageEvent('message', { data: staleResponse }));
		expect(failed).not.toHaveBeenCalled();

		decoder.decode('view-1', hash, next);
		lateMessageHandler?.(new MessageEvent('message', { data: staleResponse }));
		expect(next).not.toHaveBeenCalled();

		nextWorker.respond(nextWorker.requests[0]);
		expect(next).toHaveBeenCalledOnce();
		expect(createWorker).toHaveBeenCalledTimes(2);
	});

	test('recovers from worker creation or message submission failure', () => {
		const brokenWorker = new FakeWorker();
		vi.spyOn(brokenWorker, 'postMessage').mockImplementation(() => {
			throw new DOMException('Message could not be sent', 'DataCloneError');
		});
		const nextWorker = new FakeWorker();
		const createWorker = vi.fn()
			.mockImplementationOnce(() => { throw new Error('Worker could not be created'); })
			.mockReturnValueOnce(brokenWorker)
			.mockReturnValueOnce(nextWorker);
		const decoder = new BlurhashDecoder(createWorker);
		const failed = vi.fn();
		const next = vi.fn();

		expect(() => decoder.decode('view-1', hash, failed)).not.toThrow();
		expect(() => decoder.decode('view-1', hash, failed)).not.toThrow();
		expect(brokenWorker.terminate).toHaveBeenCalledOnce();
		decoder.decode('view-1', hash, next);
		nextWorker.respond(nextWorker.requests[0]);

		expect(failed).not.toHaveBeenCalled();
		expect(next).toHaveBeenCalledOnce();
	});

	test('decodes synchronously when no worker is available', () => {
		const decoder = new BlurhashDecoder(null);
		const callback = vi.fn();

		decoder.decode('view-1', '!', callback);

		expect(callback).toHaveBeenCalledWith('!', null);
	});
});

describe('MkBlurhash', () => {
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	function mockCanvasContext() {
		const context = {
			canvas: window.document.createElement('canvas'),
			beginPath: vi.fn(),
			fillRect: vi.fn(),
			fillStyle: '',
			putImageData: vi.fn<(imageData: ImageData, dx: number, dy: number) => void>(),
			drawImage: vi.fn(),
		};
		vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as Partial<CanvasRenderingContext2D> as CanvasRenderingContext2D);
		return context;
	}

	test('draws the decoded image scaled to the canvas without any WebGL context', async () => {
		const context = mockCanvasContext();
		const hash = 'LEHV6nWB2yk8pyo0adR*.7kCMdnj';

		const { container } = render(MkBlurhash, { props: { blurhash: hash, width: 200, height: 100 } });
		await vi.waitFor(() => expect(context.drawImage).toHaveBeenCalled());

		expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalledWith('webgl2', expect.anything());
		expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalledWith('webgl2');
		const [imageData] = context.putImageData.mock.calls[0];
		expect([imageData.width, imageData.height]).toEqual([BLURHASH_DECODE_SIZE, BLURHASH_DECODE_SIZE]);
		expect(imageData.data).toEqual(decodeBlurhash(hash, BLURHASH_DECODE_SIZE, BLURHASH_DECODE_SIZE));
		expect(context.drawImage).toHaveBeenLastCalledWith(context.canvas, 0, 0, 128, 64);
		const canvas = container.querySelector('canvas');
		expect([canvas?.width, canvas?.height]).toEqual([128, 64]);
	});

	test('keeps only the average colour for a malformed hash', async () => {
		const context = mockCanvasContext();

		render(MkBlurhash, { props: { blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMd!j' } });
		await vi.waitFor(() => expect(context.fillRect).toHaveBeenCalled());

		expect(context.putImageData).not.toHaveBeenCalled();
		expect(context.drawImage).not.toHaveBeenCalled();
	});
});
