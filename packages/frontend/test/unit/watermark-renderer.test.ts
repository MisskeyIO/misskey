/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { WatermarkLayers } from '@/utility/watermark/WatermarkRenderer.js';
import { WatermarkRenderer } from '@/utility/watermark/WatermarkRenderer.js';

vi.mock('@@/js/config.js', () => ({ url: 'https://example.test', host: 'example.test' }));
vi.mock('@/i.js', () => ({ ensureSignin: () => ({ id: 'me', avatarUrl: null }) }));
vi.mock('@/utility/webgl.js', () => ({
	createTexture: vi.fn(() => ({})),
	initShaderProgram: vi.fn(() => ({})),
}));
vi.mock('qr-code-styling', () => ({
	default: class {
		getRawData() {
			return Promise.resolve(new Blob());
		}
	},
}));

const textLayer: WatermarkLayers[number] = {
	id: 'text', type: 'text', text: 'watermark', repeat: false, noBoundingBoxExpansion: false,
	scale: 0.3, angle: 0, align: { x: 'right', y: 'bottom' }, opacity: 0.75,
};
const qrLayer: WatermarkLayers[number] = {
	id: 'qr', type: 'qr', data: 'https://example.test', scale: 0.3, align: { x: 'right', y: 'bottom' }, opacity: 1,
};

type TexImage2D = (
	target: number, level: number, internalFormat: number, width: number, height: number,
	border: number, format: number, type: number, pixels: TexImageSource | null,
) => void;

function mockCanvas(options: {
	maxTextureSize?: number;
	getBufferSize?: (width: number, height: number) => [number, number];
} = {}) {
	const canvas = document.createElement('canvas');
	const getBufferSize = () => options.getBufferSize?.(canvas.width, canvas.height) ?? [canvas.width, canvas.height];
	const maxTextureSize = options.maxTextureSize ?? 8192;
	const gl = {
		MAX_TEXTURE_SIZE: 0x0D33,
		MAX_RENDERBUFFER_SIZE: 0x84E8,
		MAX_VIEWPORT_DIMS: 0x0D3A,
		TEXTURE_2D: 0x0DE1,
		RGBA: 0x1908,
		UNSIGNED_BYTE: 0x1401,
		get drawingBufferWidth() { return getBufferSize()[0]; },
		get drawingBufferHeight() { return getBufferSize()[1]; },
		getParameter(name: number) {
			switch (name) {
				case gl.MAX_TEXTURE_SIZE: return maxTextureSize;
				case gl.MAX_RENDERBUFFER_SIZE: return maxTextureSize;
				case gl.MAX_VIEWPORT_DIMS: return new Int32Array([maxTextureSize, maxTextureSize]);
				default: throw new Error(`Unexpected GL parameter: ${name}`);
			}
		},
		getExtension: vi.fn(() => ({ loseContext: vi.fn() })),
		viewport: vi.fn(),
		createBuffer: vi.fn(),
		bindBuffer: vi.fn(),
		bufferData: vi.fn(),
		activeTexture: vi.fn(),
		bindTexture: vi.fn(),
		texParameteri: vi.fn(),
		texImage2D: vi.fn<TexImage2D>(),
		deleteTexture: vi.fn(),
		deleteProgram: vi.fn(),
		deleteFramebuffer: vi.fn(),
		getAttribLocation: vi.fn(),
		vertexAttribPointer: vi.fn(),
		enableVertexAttribArray: vi.fn(),
		createFramebuffer: vi.fn(() => ({})),
		bindFramebuffer: vi.fn(),
		framebufferTexture2D: vi.fn(),
		useProgram: vi.fn(),
		getUniformLocation: vi.fn((_program: WebGLProgram, name: string) => name),
		uniform2fv: vi.fn(),
		uniform2f: vi.fn(),
		uniform1i: vi.fn(),
		uniform1f: vi.fn(),
		drawArrays: vi.fn(),
	};
	vi.spyOn(canvas, 'getContext').mockReturnValue(gl as unknown as WebGL2RenderingContext);

	const drawImage = vi.fn();
	const getImageData = vi.fn((_x: number, _y: number, width: number, height: number) => ({ width, height }));
	const contexts2d: HTMLCanvasElement[] = [];
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement, contextId: string) {
		if (contextId !== '2d') throw new Error(`Unexpected canvas context: ${contextId}`);
		contexts2d.push(this);
		return {
			canvas: this,
			drawImage,
			getImageData,
			fillText: vi.fn(),
			measureText: () => ({ actualBoundingBoxLeft: 0, actualBoundingBoxRight: 300, actualBoundingBoxAscent: 40, actualBoundingBoxDescent: 10 }),
		} as unknown as CanvasRenderingContext2D;
	});

	const baseUploadSizes = () => gl.texImage2D.mock.calls.map(call => call.slice(3, 5));

	return { canvas, gl, drawImage, getImageData, contexts2d, baseUploadSizes };
}

function createRenderer(canvas: HTMLCanvasElement, width: number, height: number, options: {
	renderWidth?: number;
	renderHeight?: number;
	maxWidth?: number;
	maxHeight?: number;
} = {}) {
	const image = new Image(width, height);
	const renderer = new WatermarkRenderer({
		canvas,
		image,
		renderWidth: options.renderWidth ?? width,
		renderHeight: options.renderHeight ?? height,
		maxWidth: options.maxWidth,
		maxHeight: options.maxHeight,
		preserveDrawingBuffer: true,
	});
	return { renderer, image };
}

let createImageBitmap: ReturnType<typeof vi.fn>;
let closeBitmap: ReturnType<typeof vi.fn>;

beforeEach(() => {
	closeBitmap = vi.fn();
	createImageBitmap = vi.fn(async () => ({ width: 512, height: 512, close: closeBitmap }));
	vi.stubGlobal('createImageBitmap', createImageBitmap);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('WatermarkRenderer', () => {
	test('downscales a 40 MP photo below a 4096 texture limit before uploading it', () => {
		const { canvas, gl, drawImage } = mockCanvas({ maxTextureSize: 4096 });
		const { image } = createRenderer(canvas, 7728, 5152);

		expect([canvas.width, canvas.height]).toEqual([4096, 2730]);
		expect(drawImage).toHaveBeenCalledExactlyOnceWith(image, 0, 0, 4096, 2730);
		expect(gl.texImage2D).toHaveBeenCalledExactlyOnceWith(gl.TEXTURE_2D, 0, gl.RGBA, 4096, 2730, 0, gl.RGBA, gl.UNSIGNED_BYTE, expect.any(HTMLCanvasElement));
		expect(drawImage.mock.invocationCallOrder[0]).toBeLessThan(gl.texImage2D.mock.invocationCallOrder[0]);

		const uploaded = gl.texImage2D.mock.calls[0][8] as HTMLCanvasElement;
		expect(uploaded).not.toBe(image);
		expect([uploaded.width, uploaded.height]).toEqual([0, 0]);
	});

	test('renders directly at the compression target and keeps the aspect ratio', () => {
		const { canvas, gl, drawImage } = mockCanvas();
		createRenderer(canvas, 7728, 5152, { maxWidth: 1500, maxHeight: 1500 });

		expect([canvas.width, canvas.height]).toEqual([1500, 1000]);
		expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLImageElement), 0, 0, 1500, 1000);
		expect(gl.texImage2D.mock.calls.map(call => call.slice(3, 5))).toEqual([[1500, 1000]]);
		expect(gl.viewport).toHaveBeenLastCalledWith(0, 0, 1500, 1000);
	});

	test('fits a portrait photo inside a square limit', () => {
		const { canvas, baseUploadSizes } = mockCanvas();
		createRenderer(canvas, 5152, 7728, { maxWidth: 1000, maxHeight: 1000 });

		expect([canvas.width, canvas.height]).toEqual([666, 1000]);
		expect(baseUploadSizes()).toEqual([[666, 1000]]);
	});

	test('shrinks the canvas again when the drawing buffer is silently clamped', () => {
		const { canvas, gl, baseUploadSizes } = mockCanvas({
			getBufferSize: (width, height) => width === 7728 && height === 5152 ? [4096, 3200] : [width, height],
		});
		createRenderer(canvas, 7728, 5152);

		expect([canvas.width, canvas.height]).toEqual([4096, 2730]);
		expect([gl.drawingBufferWidth, gl.drawingBufferHeight]).toEqual([canvas.width, canvas.height]);
		expect(gl.viewport).toHaveBeenLastCalledWith(0, 0, 4096, 2730);
		expect(baseUploadSizes()).toEqual([[4096, 2730]]);
	});

	test('throws when the drawing buffer is unavailable', () => {
		const { canvas } = mockCanvas({ getBufferSize: (width, height) => width === 1 && height === 1 ? [1, 1] : [0, 0] });

		expect(() => createRenderer(canvas, 1500, 1000)).toThrow('WebGL drawing buffer is unavailable');
	});

	test('uploads an image that already fits without copying it', () => {
		const { canvas, gl, drawImage } = mockCanvas();
		const { image } = createRenderer(canvas, 1500, 1000);

		expect(drawImage).not.toHaveBeenCalled();
		expect(gl.texImage2D).toHaveBeenCalledExactlyOnceWith(gl.TEXTURE_2D, 0, gl.RGBA, 1500, 1000, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
	});

	test('clamps changeResolution() to the same limits', () => {
		const { canvas } = mockCanvas({ maxTextureSize: 4096 });
		const { renderer } = createRenderer(canvas, 1500, 1000, { maxWidth: 2000, maxHeight: 2000 });

		renderer.changeResolution(8000, 4000);

		expect([canvas.width, canvas.height]).toEqual([2000, 1000]);
	});

	test('downscales and closes the QR code bitmap after uploading it', async () => {
		const { canvas, gl, drawImage } = mockCanvas();
		const { renderer } = createRenderer(canvas, 300, 200);
		gl.texImage2D.mockClear();

		await renderer.render([qrLayer]);

		expect(drawImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ width: 512, height: 512 }), 0, 0, 300, 300);
		expect(gl.texImage2D.mock.calls.map(call => call.slice(3, 5))).toEqual([[300, 300]]);
		expect(closeBitmap).toHaveBeenCalledOnce();
		expect(closeBitmap.mock.invocationCallOrder[0]).toBeGreaterThan(gl.texImage2D.mock.invocationCallOrder[0]);
		expect(gl.drawArrays).toHaveBeenCalledOnce();
	});

	test('closes the QR code bitmap without uploading it when destroyed mid-render', async () => {
		const { canvas, gl } = mockCanvas();
		const { renderer } = createRenderer(canvas, 1500, 1000);
		gl.texImage2D.mockClear();

		const rendering = renderer.render([qrLayer]);
		renderer.destroy(false);
		await rendering;

		expect(closeBitmap).toHaveBeenCalledOnce();
		expect(gl.texImage2D).not.toHaveBeenCalled();
		expect(gl.drawArrays).not.toHaveBeenCalled();
	});

	test('frees the text rasterization canvas once its pixels are read', async () => {
		const { canvas, gl, getImageData, contexts2d } = mockCanvas();
		const { renderer } = createRenderer(canvas, 1500, 1000);

		await renderer.render([textLayer]);

		expect(getImageData).toHaveBeenCalledOnce();
		expect(contexts2d).toHaveLength(1);
		expect([contexts2d[0].width, contexts2d[0].height]).toEqual([0, 0]);
		expect(gl.drawArrays).toHaveBeenCalledOnce();
	});

	test('frees the output canvas only when the canvas is disposed', () => {
		const { canvas, gl } = mockCanvas();
		const { renderer: kept } = createRenderer(canvas, 1500, 1000);
		kept.destroy(false);
		expect([canvas.width, canvas.height]).toEqual([1500, 1000]);
		expect(gl.getExtension).not.toHaveBeenCalled();

		const { renderer: disposed } = createRenderer(canvas, 1500, 1000);
		disposed.destroy();
		expect([canvas.width, canvas.height]).toEqual([0, 0]);
		expect(gl.getExtension).toHaveBeenCalledWith('WEBGL_lose_context');
	});
});
