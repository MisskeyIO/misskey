<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<canvas
	v-show="show"
	ref="canvas"
	:width="canvasWidth"
	:height="canvasHeight"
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
	// v-showが何故か動作しないため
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

watch([() => props.blurhash, () => props.onlyAvgColor, canvasWidth, canvasHeight], draw, { flush: 'post' });

function drawDecoded(hash: string, pixels: Uint8ClampedArray<ArrayBuffer> | null) {
	// 復号を待つ間に表示内容が変わっていたら古い結果は描かない
	if (pixels == null || hash !== props.blurhash || props.onlyAvgColor) return;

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

function drawAvg() {
	if (!canvas.value) return;

	const color = (props.blurhash != null && extractAvgColorFromBlurhash(props.blurhash)) || '#888';

	const ctx = canvas.value.getContext('2d');
	if (!ctx) return;

	// avgColorでお茶をにごす
	ctx.beginPath();
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, canvasWidth.value, canvasHeight.value);
}

function draw() {
	if (isTest && props.blurhash == null) return;

	drawAvg();

	if (props.blurhash == null) return;

	if (props.onlyAvgColor) return;

	decoder.decode(viewId, props.blurhash, drawDecoded);
}

onMounted(draw);

onUnmounted(() => {
	decoder.cancel(viewId);
});
</script>
