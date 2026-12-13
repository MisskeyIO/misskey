/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// BlurHash を CPU だけで RGBA ピクセルに復号する。
// 以前使っていた buraha@0.0.1 は描画のたびに WebGL2 のシェーダー・プログラム・バッファ・テクスチャを作って解放せず、
// Android でバックグラウンド復帰時にタブが落ちる一因になっていた (MIF-161)。
// 描画結果は buraha と同じ: 成分グリッド上で DCT を評価し、Catmull-Rom 双三次補間で拡大してから sRGB に戻す。

export const BLURHASH_DECODE_SIZE = 64;

const BASE83_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

function decodeBase83(hash: string, start: number, end: number): number | null {
	let value = 0;
	for (let i = start; i < end; i++) {
		const digit = BASE83_DIGITS.indexOf(hash.charAt(i));
		if (digit === -1) return null;
		value = value * 83 + digit;
	}
	return value;
}

function srgbToLinear(channel: number): number {
	const value = channel / 255;
	return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(value: number): number {
	const srgb = value < 0.0031308 ? value * 12.92 : value ** (1 / 2.4) * 1.055 - 0.055;
	// Uint8ClampedArray への代入で 0-255 への丸めとクランプが行われる
	return srgb * 255;
}

function signSquare(quantized: number): number {
	const value = (quantized - 9) / 9;
	return Math.sign(value) * value * value;
}

function catmullRom(a: number, b: number, c: number, d: number, t: number): number {
	const t2 = t * t;
	return (d / 2 - c * 3 / 2 + b * 3 / 2 - a / 2) * t2 * t
		+ (a - b * 5 / 2 + c * 2 - d / 2) * t2
		+ (c / 2 - a / 2) * t
		+ b;
}

function clamp(value: number, max: number): number {
	return value < 0 ? 0 : value > max ? max : value;
}

/**
 * BlurHash を width x height の RGBA ピクセル列に復号する。
 * 形式が不正なハッシュには例外を投げずに null を返す。
 */
export function decodeBlurhash(hash: string, width: number, height: number, punch = 1): Uint8ClampedArray<ArrayBuffer> | null {
	if (hash.length < 6) return null;

	const sizeFlag = decodeBase83(hash, 0, 1);
	const quantizedMaximum = decodeBase83(hash, 1, 2);
	if (sizeFlag == null || quantizedMaximum == null) return null;

	const cols = (sizeFlag % 9) + 1;
	const rows = Math.floor(sizeFlag / 9) + 1;
	if (hash.length !== 4 + 2 * cols * rows) return null;

	const maximum = ((quantizedMaximum + 1) / 166) * punch;

	// 成分 i (x = i % cols, y = floor(i / cols)) の線形 RGB 係数
	const components = new Float64Array(cols * rows * 3);
	const dc = decodeBase83(hash, 2, 6);
	if (dc == null) return null;
	components[0] = srgbToLinear(dc >> 16);
	components[1] = srgbToLinear((dc >> 8) & 255);
	components[2] = srgbToLinear(dc & 255);
	for (let i = 1; i < cols * rows; i++) {
		const ac = decodeBase83(hash, 4 + i * 2, 6 + i * 2);
		if (ac == null) return null;
		components[i * 3] = signSquare(Math.floor(ac / 361)) * maximum;
		components[i * 3 + 1] = signSquare(Math.floor(ac / 19) % 19) * maximum;
		components[i * 3 + 2] = signSquare(ac % 19) * maximum;
	}

	// 画像上の位置 (gx / cols, gy / rows) における線形 RGB 値
	const grid = new Float64Array(cols * rows * 3);
	for (let gy = 0; gy < rows; gy++) {
		for (let gx = 0; gx < cols; gx++) {
			const cell = (gy * cols + gx) * 3;
			for (let y = 0; y < rows; y++) {
				const basisY = Math.cos(Math.PI * y * gy / rows);
				for (let x = 0; x < cols; x++) {
					const basis = basisY * Math.cos(Math.PI * x * gx / cols);
					const component = (y * cols + x) * 3;
					grid[cell] += components[component] * basis;
					grid[cell + 1] += components[component + 1] * basis;
					grid[cell + 2] += components[component + 2] * basis;
				}
			}
		}
	}

	const pixels = new Uint8ClampedArray(width * height * 4);
	const sampleCols = new Int32Array(4);
	const sampleRows = new Int32Array(4);
	const interpolatedRows = new Float64Array(4);
	for (let py = 0; py < height; py++) {
		const sy = (py + 0.5) / height * rows;
		const y0 = Math.floor(sy);
		const ty = sy - y0;
		for (let j = 0; j < 4; j++) sampleRows[j] = clamp(y0 - 1 + j, rows - 1) * cols;

		for (let px = 0; px < width; px++) {
			const sx = (px + 0.5) / width * cols;
			const x0 = Math.floor(sx);
			const tx = sx - x0;
			for (let i = 0; i < 4; i++) sampleCols[i] = clamp(x0 - 1 + i, cols - 1);

			const offset = (py * width + px) * 4;
			for (let channel = 0; channel < 3; channel++) {
				for (let j = 0; j < 4; j++) {
					const row = sampleRows[j];
					interpolatedRows[j] = catmullRom(
						grid[(row + sampleCols[0]) * 3 + channel],
						grid[(row + sampleCols[1]) * 3 + channel],
						grid[(row + sampleCols[2]) * 3 + channel],
						grid[(row + sampleCols[3]) * 3 + channel],
						tx,
					);
				}
				pixels[offset + channel] = linearToSrgb(catmullRom(interpolatedRows[0], interpolatedRows[1], interpolatedRows[2], interpolatedRows[3], ty));
			}
			pixels[offset + 3] = 255;
		}
	}

	return pixels;
}

export type BlurhashDecodeRequest = {
	id: string;
	requestId: number;
	hash: string;
};

export type BlurhashDecodeResponse = {
	id: string;
	requestId: number;
	hash: string;
	/** BLURHASH_DECODE_SIZE x BLURHASH_DECODE_SIZE の RGBA。ハッシュが不正なら null */
	pixels: Uint8ClampedArray<ArrayBuffer> | null;
};

/** Worker が受け取ったメッセージを検証して復号する。リクエストとして不正なら null */
export function handleBlurhashDecodeRequest(data: unknown): BlurhashDecodeResponse | null {
	if (typeof data !== 'object' || data === null) return null;
	if (!('id' in data) || typeof data.id !== 'string') return null;
	if (!('requestId' in data) || typeof data.requestId !== 'number') return null;
	if (!('hash' in data) || typeof data.hash !== 'string') return null;
	return {
		id: data.id,
		requestId: data.requestId,
		hash: data.hash,
		pixels: decodeBlurhash(data.hash, BLURHASH_DECODE_SIZE, BLURHASH_DECODE_SIZE),
	};
}

export interface BlurhashWorkerPort {
	postMessage(message: BlurhashDecodeRequest): void;
	onmessage: ((event: MessageEvent<BlurhashDecodeResponse>) => void) | null;
	onerror: ((event: ErrorEvent) => void) | null;
	onmessageerror: ((event: MessageEvent) => void) | null;
	terminate(): void;
}

export type BlurhashDecodedCallback = (hash: string, pixels: Uint8ClampedArray<ArrayBuffer> | null) => void;

/**
 * 表示中の BlurHash ごとに復号結果を届ける。
 * Worker は 1 つだけを遅延生成し、各 viewId の最新の要求だけを保持する。
 * Worker を使えない環境 (createWorker が null) ではその場で復号する。
 */
export class BlurhashDecoder {
	private readonly pending = new Map<string, { requestId: number; callback: BlurhashDecodedCallback; }>();
	private requestId = 0;
	private worker: BlurhashWorkerPort | null = null;

	constructor(private readonly createWorker: (() => BlurhashWorkerPort) | null) {}

	public decode(viewId: string, hash: string, callback: BlurhashDecodedCallback): void {
		if (this.createWorker == null) {
			callback(hash, decodeBlurhash(hash, BLURHASH_DECODE_SIZE, BLURHASH_DECODE_SIZE));
			return;
		}

		try {
			const worker = this.getWorker(this.createWorker);
			const requestId = ++this.requestId;
			this.pending.set(viewId, { requestId, callback });
			worker.postMessage({ id: viewId, requestId, hash });
		} catch (error) {
			if (this.worker != null) this.resetWorker(this.worker);
			console.warn('Could not start BlurHash decoding', error);
		}
	}

	/** 以降に届く viewId 宛ての応答を捨てる */
	public cancel(viewId: string): void {
		this.pending.delete(viewId);
	}

	private getWorker(createWorker: () => BlurhashWorkerPort): BlurhashWorkerPort {
		if (this.worker != null) return this.worker;

		const worker = createWorker();
		worker.onmessage = (event) => {
			const { id, requestId, hash, pixels } = event.data;
			const pending = this.pending.get(id);
			if (pending == null || pending.requestId !== requestId) return;
			this.pending.delete(id);
			pending.callback(hash, pixels);
		};
		worker.onerror = () => this.resetWorker(worker);
		worker.onmessageerror = () => this.resetWorker(worker);
		this.worker = worker;
		return worker;
	}

	private resetWorker(worker: BlurhashWorkerPort): void {
		if (this.worker !== worker) return;
		// 待機中の表示には既に描画した平均色を残す
		this.pending.clear();
		this.worker = null;
		worker.onmessage = null;
		worker.onerror = null;
		worker.onmessageerror = null;
		worker.terminate();
	}
}
