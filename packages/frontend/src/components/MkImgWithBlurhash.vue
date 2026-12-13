<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="['chromatic-ignore', $style.root, { [$style.cover]: cover }]" :title="title ?? ''">
	<TransitionGroup
		:duration="prefer.s.animation && props.transition?.duration || undefined"
		:enterActiveClass="prefer.s.animation && props.transition?.enterActiveClass || undefined"
		:leaveActiveClass="prefer.s.animation && (props.transition?.leaveActiveClass ?? $style.transition_leaveActive) || undefined"
		:enterFromClass="prefer.s.animation && props.transition?.enterFromClass || undefined"
		:leaveToClass="prefer.s.animation && props.transition?.leaveToClass || undefined"
		:enterToClass="prefer.s.animation && props.transition?.enterToClass || undefined"
		:leaveFromClass="prefer.s.animation && props.transition?.leaveFromClass || undefined"
	>
		<MkBlurhash
			key="canvas"
			:class="$style.canvas"
			:blurhash="hash ?? null"
			:height="height"
			:width="width"
			:onlyAvgColor="props.onlyAvgColor"
			:show="hide"
		/>
		<img
			v-show="!hide"
			key="img"
			:height="height"
			:width="width"
			:class="$style.img"
			:src="src || undefined"
			:title="title ?? undefined"
			:alt="alt ?? undefined"
			:data-marker="marker ?? undefined"
			loading="eager"
			decoding="async"
			draggable="false"
			tabindex="-1"
			style="-webkit-user-drag: none;"
			@load="onImageLoad"
			@error="onImageError"
		/>
	</TransitionGroup>
</div>
</template>

<script lang="ts" setup>
import { computed, watch, ref } from 'vue';
import { prefer } from '@/preferences.js';
import MkBlurhash from '@/components/MkBlurhash.vue';

const props = withDefaults(defineProps<{
	transition?: {
		duration?: number | { enter: number; leave: number; };
		enterActiveClass?: string;
		leaveActiveClass?: string;
		enterFromClass?: string;
		leaveToClass?: string;
		enterToClass?: string;
		leaveFromClass?: string;
	} | null;
	src?: string | null;
	hash?: string | null;
	alt?: string | null;
	title?: string | null;
	height?: number;
	width?: number;
	cover?: boolean;
	forceBlurhash?: boolean;
	onlyAvgColor?: boolean; // 軽量化のためにBlurhashを使わずに平均色だけを描画
	marker?: string;
}>(), {
	transition: null,
	src: null,
	alt: '',
	title: null,
	height: 64,
	width: 64,
	cover: true,
	forceBlurhash: false,
	onlyAvgColor: false,
});

const emit = defineEmits<{
	(event: 'error', error: Event): void;
}>();

const loaded = ref(false);
const hide = computed(() => !loaded.value || props.forceBlurhash);

function onImageLoad(event: Event) {
	const image = event.currentTarget as HTMLImageElement;
	if (!props.src || image.getAttribute('src') !== props.src || image.currentSrc !== image.src) return;
	loaded.value = true;
}

function onImageError(event: Event) {
	const image = event.currentTarget as HTMLImageElement;
	if (!props.src || image.getAttribute('src') !== props.src) return;
	loaded.value = false;
	emit('error', event);
}

watch(() => props.src, () => {
	loaded.value = false;
});
</script>

<style lang="scss" module>
.transition_leaveActive {
	position: absolute;
	top: 0;
	left: 0;
}
.root {
	position: relative;
	width: 100%;
	height: 100%;

	&.cover {
		> .canvas,
		> .img {
			object-fit: cover;
		}
	}
}

.canvas,
.img {
	display: block;
	width: 100%;
	height: 100%;
}

.canvas {
	object-fit: contain;
}

.img {
	object-fit: contain;
}
</style>
