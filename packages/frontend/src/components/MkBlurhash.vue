<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<canvas
	v-show="show"
	ref="canvas"
	width="0"
	height="0"
	draggable="false"
	tabindex="-1"
	style="-webkit-user-drag: none;"
></canvas>
</template>

<script lang="ts">
import DrawBlurhash from '@/workers/draw-blurhash?worker';
import { BLURHASH_DECODE_SIZE, BlurhashDecoder } from '@/utility/draw-blurhash.js';

// テスト環境で Web Worker インスタンスは作成できない
const isTest = import.meta.env.MODE === 'test' || ('isPlaywright' in window && window.isPlaywright === true);

const decoder = new BlurhashDecoder(isTest ? null : () => new DrawBlurhash());

// 復号したピクセルを置いてから表示用キャンバスへ拡大描画するための共有キャンバス
let decodedImageContext: CanvasRenderingContext2D | null = null;

function getDecodedImageContext(): CanvasRenderingContext2D | null {
	if (decodedImageContext != null) return decodedImageContext;
	const canvas = window.document.createElement('canvas');
	canvas.width = BLURHASH_DECODE_SIZE;
	canvas.height = BLURHASH_DECODE_SIZE;
	decodedImageContext = canvas.getContext('2d');
	return decodedImageContext;
}
</script>

<script lang="ts" setup>
import { computed, watch, useTemplateRef, onMounted, onUnmounted } from 'vue';
import { genId } from '@/utility/id.js';
import { extractAvgColorFromBlurhash } from '@@/js/extract-avg-color-from-blurhash.js';

const props = withDefaults(defineProps<{
	blurhash: string | null;
	onlyAvgColor?: boolean;
	width?: number;
	height?: number;
	show?: boolean;
}>(), {
	onlyAvgColor: false,
	width: 64,
	height: 64,
	show: true,
});

const canvas = useTemplateRef('canvas');
const viewId = genId();

const aspectRatio = computed(() => {
	const ratio = props.width / props.height;
	return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
});
const canvasWidth = computed(() => Math.round(64 * Math.max(1, aspectRatio.value)));
const canvasHeight = computed(() => Math.round(64 * Math.max(1, 1 / aspectRatio.value)));

let releaseObserver: MutationObserver | null = null;
let drawnHash: string | null | undefined;
let drawnOnlyAvgColor = false;
let needsDecode = false;

watch([() => props.show, () => props.blurhash, () => props.onlyAvgColor, canvasWidth, canvasHeight], updateCanvas, { flush: 'post' });

function stopObserving() {
	releaseObserver?.disconnect();
	releaseObserver = null;
}

function releaseHiddenCanvas(element: HTMLCanvasElement) {
	if (props.show || element.style.display !== 'none') return;

	stopObserving();
	if (element.width !== 0) element.width = 0;
	if (element.height !== 0) element.height = 0;
	drawnHash = undefined;
	needsDecode = false;
}

function drawDecoded(hash: string, pixels: Uint8ClampedArray<ArrayBuffer> | null) {
	// 復号を待つ間に表示内容が変わっていたら古い結果は描かない
	if (!props.show || hash !== props.blurhash || props.onlyAvgColor) return;
	needsDecode = false;
	if (pixels == null) return;

	try {
		const ctx = canvas.value?.getContext('2d');
		const decodedImage = getDecodedImageContext();
		if (!ctx || !decodedImage) return;
		decodedImage.putImageData(new ImageData(pixels, BLURHASH_DECODE_SIZE, BLURHASH_DECODE_SIZE), 0, 0);
		ctx.drawImage(decodedImage.canvas, 0, 0, canvasWidth.value, canvasHeight.value);
	} catch (error) {
		console.error('Error occurred during drawing blurhash', error);
	}
}

function drawAvg(element: HTMLCanvasElement, hash: string | null) {
	if (isTest && hash == null) return;

	const ctx = element.getContext('2d');
	if (!ctx) return;

	// avgColorでお茶をにごす
	ctx.beginPath();
	ctx.fillStyle = (hash != null && extractAvgColorFromBlurhash(hash)) || '#888';
	ctx.fillRect(0, 0, element.width, element.height);
}

function updateCanvas() {
	const element = canvas.value;
	if (!element) return;

	if (!props.show) {
		decoder.cancel(viewId);
		if (element.style.display === 'none') {
			releaseHiddenCanvas(element);
		} else if (releaseObserver == null) {
			// v-show は退場トランジションの完了後に display: none を設定する。
			releaseObserver = new MutationObserver(() => releaseHiddenCanvas(element));
			releaseObserver.observe(element, { attributes: true, attributeFilter: ['style'] });
		}
		return;
	}

	stopObserving();
	const hash = props.blurhash;
	const width = canvasWidth.value;
	const height = canvasHeight.value;
	const resized = element.width !== width || element.height !== height;

	// 退場が取り消されても描画済みのぼかしを平均色に戻さない。
	if (resized || drawnHash !== hash || drawnOnlyAvgColor !== props.onlyAvgColor) {
		if (element.width !== width) element.width = width;
		if (element.height !== height) element.height = height;
		drawAvg(element, hash);
		drawnHash = hash;
		drawnOnlyAvgColor = props.onlyAvgColor;
		needsDecode = hash != null && !props.onlyAvgColor;
		if (!needsDecode) decoder.cancel(viewId);
	}

	if (hash != null && needsDecode) decoder.decode(viewId, hash, drawDecoded);
}

onMounted(updateCanvas);

onUnmounted(() => {
	stopObserving();
	decoder.cancel(viewId);
});
</script>
