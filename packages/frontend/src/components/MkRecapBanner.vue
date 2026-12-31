<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<MkA
	v-tooltip.noDelay="i18n.ts._recap2026.title"
	to="/recap/2026"
	:class="[$style.banner, $style[layout], { [$style.animated]: prefer.s.animation }]"
	:aria-label="i18n.ts._recap2026.openBanner"
>
	<span :class="$style.label">{{ layout === 'wide' ? i18n.ts._recap2026.banner : i18n.ts._recap2026.shortBanner }}</span>
	<i v-if="layout !== 'tile'" class="ti ti-arrow-up-right" :class="$style.arrow" aria-hidden="true"></i>
</MkA>
</template>

<script lang="ts" setup>
import { i18n } from '@/i18n.js';
import { prefer } from '@/preferences.js';

defineProps<{
	layout: 'wide' | 'tile' | 'bar';
}>();
</script>

<style lang="scss" module>
.banner {
	--art: url('/client-assets/recap/2026.webp');
	--ink: color-mix(in srgb, var(--MI_THEME-fg) 12%, light-dark(black, white));

	display: inline-flex;
	position: relative;
	isolation: isolate;
	align-items: center;
	box-sizing: border-box;
	overflow: clip;
	border-radius: var(--MI-radius);
	background: var(--MI_THEME-panel);
	color: var(--ink);
	vertical-align: middle;
	font-weight: 800;
	line-height: 1.2;
	letter-spacing: -0.04em;
	white-space: nowrap;

	&::before {
		content: '';
		position: absolute;
		inset: 0;
		z-index: -1;
		background: var(--art) center / 100% 100% no-repeat;
	}

	&:hover {
		text-decoration: none;
	}

	&:focus-visible {
		outline: 2px solid var(--MI_THEME-accent);
		outline-offset: 2px;
	}
}

.wide {
	width: 162px;
	height: 60px;
	padding: 32px 0 0 9px;
	font-size: 12px;
	gap: 4px;
}

.bar {
	width: 114px;
	height: 44px;
	padding: 23px 0 0 6px;
	font-size: 11px;
	gap: 3px;
}

.tile {
	--art: url('/client-assets/recap/2026-tile.webp');

	width: 56px;
	height: 62px;
	padding-top: 42px;
	justify-content: center;
	font-size: 11px;
}

.label {
	overflow: hidden;
	text-overflow: ellipsis;
}

.arrow {
	flex: none;
	font-size: 1.15em;
	-webkit-text-stroke: 0.6px;
}

html[data-color-scheme=dark] .banner {
	--art: url('/client-assets/recap/2026-night.webp');

	&.tile {
		--art: url('/client-assets/recap/2026-tile-night.webp');
	}
}

@media (hover: hover) and (prefers-reduced-motion: no-preference) {
	.animated {
		&::before, .arrow {
			transition: transform 200ms ease-out;
		}

		&:hover::before {
			transform: scale(1.04);
		}

		&:hover .arrow {
			transform: translate(1px, -1px);
		}
	}
}
</style>
