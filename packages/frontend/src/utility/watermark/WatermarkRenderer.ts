/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import QRCodeStyling from 'qr-code-styling';
import { url, host } from '@@/js/config.js';
import { getProxiedImageUrl } from '../media-proxy.js';
import { fn as fn_watermark } from './watermark.js';
import { fn as fn_stripe } from '@/utility/image-compositor-functions/stripe.js';
import { fn as fn_poladot } from '@/utility/image-compositor-functions/polkadot.js';
import { fn as fn_checker } from '@/utility/image-compositor-functions/checker.js';
import { ImageCompositor } from '@/lib/ImageCompositor.js';
import { ensureSignin } from '@/i.js';

type Align = { x: 'left' | 'center' | 'right'; y: 'top' | 'center' | 'bottom'; margin?: number; };

export type WatermarkLayers = ({
	id: string;
	type: 'text';
	text: string;
	repeat: boolean;
	noBoundingBoxExpansion: boolean;
	scale: number;
	angle: number;
	align: Align;
	opacity: number;
} | {
	id: string;
	type: 'image';
	imageUrl: string | null;
	imageId: string | null;
	cover: boolean;
	repeat: boolean;
	noBoundingBoxExpansion: boolean;
	scale: number;
	angle: number;
	align: Align;
	opacity: number;
} | {
	id: string;
	type: 'qr';
	data: string;
	scale: number;
	align: Align;
	opacity: number;
} | {
	id: string;
	type: 'stripe';
	angle: number;
	frequency: number;
	threshold: number;
	color: [r: number, g: number, b: number];
	opacity: number;
} | {
	id: string;
	type: 'polkadot';
	angle: number;
	scale: number;
	majorRadius: number;
	majorOpacity: number;
	minorDivisions: number;
	minorRadius: number;
	minorOpacity: number;
	color: [r: number, g: number, b: number];
	opacity: number;
} | {
	id: string;
	type: 'checker';
	angle: number;
	scale: number;
	color: [r: number, g: number, b: number];
	opacity: number;
})[];

export type WatermarkPreset = {
	id: string;
	name: string;
	layers: WatermarkLayers;
};

type WatermarkRendererImageCompositor = ImageCompositor<{
	watermark: typeof fn_watermark;
	stripe: typeof fn_stripe;
	polkadot: typeof fn_poladot;
	checker: typeof fn_checker;
}>;

type TextureSource = HTMLImageElement | ImageBitmap;

export class WatermarkRenderer {
	private compositor: WatermarkRendererImageCompositor;
	private canvas: HTMLCanvasElement;
	private maxWidth: number;
	private maxHeight: number;
	private maxTextureSize: number;
	private renderWidth = 1;
	private renderHeight = 1;
	private disposed = false;

	/**
	 * The source image is downscaled to the output size before it is uploaded, so callers may
	 * close an ImageBitmap they passed in as soon as the constructor returns.
	 */
	constructor(options: {
		canvas: HTMLCanvasElement,
		renderWidth: number,
		renderHeight: number,
		image: TextureSource,
		maxWidth?: number,
		maxHeight?: number,
		preserveDrawingBuffer?: boolean,
	}) {
		this.canvas = options.canvas;
		this.maxWidth = options.maxWidth ?? Infinity;
		this.maxHeight = options.maxHeight ?? Infinity;

		// The base texture can only be set at construction, so probe the GL limits on an empty compositor first.
		const probe = createCompositor(options.canvas, 1, 1, null, options.preserveDrawingBuffer);
		let scaledImage: HTMLCanvasElement | null;
		try {
			this.maxTextureSize = probe.getMaxTextureSize();
			this.fitResolution(probe, options.renderWidth, options.renderHeight);
			scaledImage = downscaleToCanvas(options.image, this.renderWidth, this.renderHeight);
		} finally {
			probe.destroy(false);
		}

		try {
			this.compositor = createCompositor(options.canvas, this.renderWidth, this.renderHeight, scaledImage ?? options.image, options.preserveDrawingBuffer);
		} finally {
			if (scaledImage != null) releaseCanvas(scaledImage);
		}
	}

	private fitResolution(compositor: WatermarkRendererImageCompositor, width: number, height: number) {
		const glLimit = compositor.getMaxRenderSize();
		let maxWidth = Math.max(1, Math.floor(Math.min(glLimit.width, this.maxWidth)));
		let maxHeight = Math.max(1, Math.floor(Math.min(glLimit.height, this.maxHeight)));

		let size;
		let buffer;
		do {
			size = fitWithin(width, height, maxWidth, maxHeight);
			compositor.changeResolution(size.width, size.height);
			buffer = compositor.getDrawingBufferSize();
			if (buffer.width < 1 || buffer.height < 1) throw new Error('WebGL drawing buffer is unavailable');

			// Chromium can shrink the backbuffer below the advertised WebGL limits.
			maxWidth = Math.min(maxWidth, buffer.width);
			maxHeight = Math.min(maxHeight, buffer.height);
		} while (buffer.width < size.width || buffer.height < size.height);

		this.renderWidth = size.width;
		this.renderHeight = size.height;
	}

	// Watermark textures only contribute their aspect ratio and are never drawn larger than the output.
	private registerOverlayTexture(key: string, image: TextureSource) {
		const limit = Math.min(this.maxTextureSize, Math.max(this.renderWidth, this.renderHeight));
		const size = fitWithin(image.width, image.height, limit, limit);
		const scaled = downscaleToCanvas(image, size.width, size.height);
		try {
			this.compositor.registerTexture(key, scaled ?? image);
		} finally {
			if (scaled != null) releaseCanvas(scaled);
		}
	}

	public async render(layers: WatermarkLayers) {
		const compositorLayers: Parameters<WatermarkRendererImageCompositor['render']>[0] = [];

		const unused = new Set(this.compositor.getKeysOfRegisteredTextures());

		for (const layer of layers) {
			if (layer.type === 'text') {
				const textureKey = `text:${layer.text}`;
				unused.delete(textureKey);
				if (!this.compositor.hasTexture(textureKey)) {
					if (_DEV_) console.log(`Baking text texture of <${textureKey}>...`);
					const image = await createTextureFromText(layer.text);
					if (this.disposed) return;
					if (image != null) this.compositor.registerTexture(textureKey, image);
				}

				compositorLayers.push({
					functionId: 'watermark',
					id: layer.id,
					params: {
						repeat: layer.repeat,
						noBoundingBoxExpansion: layer.noBoundingBoxExpansion,
						scale: layer.scale,
						align: layer.align,
						angle: layer.angle,
						opacity: layer.opacity,
						cover: false,
						watermark: textureKey,
					},
				});
			} else if (layer.type === 'image') {
				const textureKey = `url:${layer.imageUrl}`;
				unused.delete(textureKey);
				if (!this.compositor.hasTexture(textureKey)) {
					if (_DEV_) console.log(`Baking url image texture of <${textureKey}>...`);
					const image = await createTextureFromUrl(layer.imageUrl);
					if (this.disposed) return;
					if (image != null) this.registerOverlayTexture(textureKey, image);
				}

				compositorLayers.push({
					functionId: 'watermark',
					id: layer.id,
					params: {
						repeat: layer.repeat,
						noBoundingBoxExpansion: layer.noBoundingBoxExpansion,
						scale: layer.scale,
						align: layer.align,
						angle: layer.angle,
						opacity: layer.opacity,
						cover: layer.cover,
						watermark: textureKey,
					},
				});
			} else if (layer.type === 'qr') {
				const textureKey = `qr:${layer.data}`;
				unused.delete(textureKey);
				if (!this.compositor.hasTexture(textureKey)) {
					if (_DEV_) console.log(`Baking qr texture of <${textureKey}>...`);
					const image = await createTextureFromQr({ data: layer.data });
					if (image != null) {
						try {
							if (this.disposed) return;
							this.registerOverlayTexture(textureKey, image);
						} finally {
							image.close();
						}
					}
				}

				compositorLayers.push({
					functionId: 'watermark',
					id: layer.id,
					params: {
						repeat: false,
						scale: layer.scale,
						align: layer.align,
						angle: 0,
						opacity: layer.opacity,
						cover: false,
						watermark: textureKey,
					},
				});
			} else if (layer.type === 'stripe') {
				compositorLayers.push({
					functionId: 'stripe',
					id: layer.id,
					params: {
						angle: layer.angle,
						frequency: layer.frequency,
						threshold: layer.threshold,
						color: layer.color,
						opacity: layer.opacity,
					},
				});
			} else if (layer.type === 'polkadot') {
				compositorLayers.push({
					functionId: 'polkadot',
					id: layer.id,
					params: {
						angle: layer.angle,
						scale: layer.scale,
						majorRadius: layer.majorRadius,
						majorOpacity: layer.majorOpacity,
						minorDivisions: layer.minorDivisions,
						minorRadius: layer.minorRadius,
						minorOpacity: layer.minorOpacity,
						color: layer.color,
					},
				});
			} else if (layer.type === 'checker') {
				compositorLayers.push({
					functionId: 'checker',
					id: layer.id,
					params: {
						angle: layer.angle,
						scale: layer.scale,
						color: layer.color,
						opacity: layer.opacity,
					},
				});
			} else {
				// @ts-expect-error Should be unreachable
				throw new Error(`Unrecognized layer type: ${layer.type}`);
			}
		}

		for (const k of unused) {
			if (_DEV_) console.log(`Dispose unused texture <${k}>...`);
			this.compositor.unregisterTexture(k);
		}

		this.compositor.render(compositorLayers);
	}

	public changeResolution(width: number, height: number) {
		this.fitResolution(this.compositor, width, height);
	}

	/*
	 * disposeCanvas = true だとloseContextを呼ぶため、コンストラクタで渡されたcanvasも再利用不可になるので注意
	 */
	public destroy(disposeCanvas = true): void {
		this.disposed = true;
		this.compositor.destroy(disposeCanvas);
		if (disposeCanvas) releaseCanvas(this.canvas);
	}
}

function createCompositor(
	canvas: HTMLCanvasElement,
	renderWidth: number,
	renderHeight: number,
	image: TextureSource | HTMLCanvasElement | null,
	preserveDrawingBuffer: boolean | undefined,
): WatermarkRendererImageCompositor {
	return new ImageCompositor({
		canvas,
		renderWidth,
		renderHeight,
		image,
		preserveDrawingBuffer,
		functions: {
			watermark: fn_watermark,
			stripe: fn_stripe,
			polkadot: fn_poladot,
			checker: fn_checker,
		},
	});
}

function fitWithin(width: number, height: number, maxWidth: number, maxHeight: number) {
	const scale = Math.min(1, maxWidth / width, maxHeight / height);
	return {
		width: Math.max(1, Math.floor(width * scale)),
		height: Math.max(1, Math.floor(height * scale)),
	};
}

/**
 * Returns a copy no larger than width x height on either axis, or null when the image already fits.
 * The base texture is stretched over the whole output, so each axis may be scaled independently.
 */
function downscaleToCanvas(image: TextureSource, width: number, height: number): HTMLCanvasElement | null {
	const targetWidth = Math.max(1, Math.min(image.width, Math.floor(width)));
	const targetHeight = Math.max(1, Math.min(image.height, Math.floor(height)));
	if (targetWidth >= image.width && targetHeight >= image.height) return null;

	const canvas = window.document.createElement('canvas');
	canvas.width = targetWidth;
	canvas.height = targetHeight;
	const ctx = canvas.getContext('2d');
	if (ctx == null) {
		releaseCanvas(canvas);
		throw new Error('Failed to initialize 2D canvas for image resizing');
	}
	ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
	return canvas;
}

// Zero-sizing frees the backing store immediately instead of waiting for GC.
function releaseCanvas(canvas: HTMLCanvasElement) {
	canvas.width = 0;
	canvas.height = 0;
}

async function createTextureFromUrl(imageUrl: string | null) {
	if (imageUrl == null || imageUrl.trim() === '') return null;

	const image = await new Promise<HTMLImageElement>((resolve, reject) => {
		const img = new Image();
		img.crossOrigin = 'anonymous';
		img.onload = () => resolve(img);
		img.onerror = reject;
		img.src = getProxiedImageUrl(imageUrl); // CORS対策
	}).catch(() => null);

	if (image == null) return null;

	return image;
}

async function createTextureFromText(text: string | null, resolution = 2048) {
	if (text == null || text.trim() === '') return null;

	const ctx = window.document.createElement('canvas').getContext('2d')!;
	ctx.canvas.width = resolution;
	ctx.canvas.height = resolution / 4;
	const fontSize = resolution / 32;
	const margin = fontSize / 2;
	ctx.shadowColor = '#000000';
	ctx.shadowBlur = fontSize / 4;

	//ctx.fillStyle = '#00ff00';
	//ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);

	ctx.fillStyle = '#ffffff';
	ctx.font = `bold ${fontSize}px sans-serif`;
	ctx.textBaseline = 'middle';

	ctx.fillText(text, margin, ctx.canvas.height / 2);

	const textMetrics = ctx.measureText(text);
	const cropWidth = (Math.ceil(textMetrics.actualBoundingBoxRight + textMetrics.actualBoundingBoxLeft) + margin + margin);
	const cropHeight = (Math.ceil(textMetrics.actualBoundingBoxAscent + textMetrics.actualBoundingBoxDescent) + margin + margin);
	try {
		return ctx.getImageData(0, (ctx.canvas.height / 2) - (cropHeight / 2), cropWidth, cropHeight);
	} finally {
		releaseCanvas(ctx.canvas);
	}
}

async function createTextureFromQr(options: { data: string | null }, resolution = 512) {
	const $i = ensureSignin();

	const qrCodeInstance = new QRCodeStyling({
		width: resolution,
		height: resolution,
		margin: 42,
		type: 'canvas',
		data: options.data == null || options.data === '' ? `${url}/users/${$i.id}` : options.data,
		image: $i.avatarUrl,
		qrOptions: {
			typeNumber: 0,
			mode: 'Byte',
			errorCorrectionLevel: 'H',
		},
		imageOptions: {
			hideBackgroundDots: true,
			imageSize: 0.3,
			margin: 16,
			crossOrigin: 'anonymous',
		},
		dotsOptions: {
			type: 'dots',
		},
		cornersDotOptions: {
			type: 'dot',
		},
		cornersSquareOptions: {
			type: 'extra-rounded',
		},
	});

	const blob = await qrCodeInstance.getRawData('png') as Blob | null;
	if (blob == null) return null;

	const image = await window.createImageBitmap(blob);

	return image;
}
