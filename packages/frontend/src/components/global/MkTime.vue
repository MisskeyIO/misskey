<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<time :title="absolute" :class="{ [$style.old1]: colored && (ago > 60 * 60 * 24 * 90), [$style.old2]: colored && (ago > 60 * 60 * 24 * 180) }">
	<template v-if="invalid">{{ i18n.ts._ago.invalid }}</template>
	<template v-else-if="mode === 'relative'">{{ relative }}</template>
	<template v-else-if="mode === 'absolute'">{{ absolute }}</template>
	<template v-else-if="mode === 'detail'">{{ absolute }} ({{ relative }})</template>
</time>
</template>

<script lang="ts" setup>
import isChromatic from 'chromatic/isChromatic';
import { computed } from 'vue';
import { dateTimeFormat } from '@@/js/intl-const.js';
import { i18n } from '@/i18n.js';
import { useLowresTime } from '@/composables/use-lowres-time.js';
import { getRelativeTimeOffset } from '@/utility/relative-time-clock.js';

const props = withDefaults(defineProps<{
	time: Date | string | number | null;
	origin?: Date | null;
	mode?: 'relative' | 'absolute' | 'detail';
	colored?: boolean;
}>(), {
	origin: isChromatic() ? () => new Date('2023-04-01T00:00:00Z') : null,
	mode: 'relative',
});

function getDateSafe(n: Date | string | number) {
	try {
		if (n instanceof Date) {
			return n;
		}
		return new Date(n);
	} catch (err) {
		return {
			getTime: () => NaN,
		};
	}
}

const timestamp = computed(() => props.time == null ? NaN : getDateSafe(props.time).getTime());
const invalid = computed(() => Number.isNaN(timestamp.value));
const absolute = computed(() => invalid.value ? i18n.ts._ago.invalid : dateTimeFormat.format(timestamp.value));

// 予約日時などの detail 表示や基準時刻の指定にはサーバー補正を使わない。
const offset = computed(() => props.origin == null && props.mode === 'relative' ? getRelativeTimeOffset() : 0);
// 端末時計の修正で補正が解除されたら、次の共有タイマーを待たずに端末時刻も取り直す。
const actualNow = useLowresTime(computed(() => [timestamp.value, offset.value]));
const now = computed(() => props.origin?.getTime() ?? actualNow.value + offset.value);

const ago = computed(() => (now.value - timestamp.value) / 1000/*ms*/);

const relative = computed<string>(() => {
	if (props.mode === 'absolute') return ''; // absoluteではrelativeを使わないので計算しない
	if (invalid.value) return i18n.ts._ago.invalid;

	const seconds = ago.value;

	return (
		seconds >= 31536000 ? i18n.tsx._ago.yearsAgo({ n: Math.round(seconds / 31536000).toString() }) :
		seconds >= 2592000 ? i18n.tsx._ago.monthsAgo({ n: Math.round(seconds / 2592000).toString() }) :
		seconds >= 604800 ? i18n.tsx._ago.weeksAgo({ n: Math.round(seconds / 604800).toString() }) :
		seconds >= 86400 ? i18n.tsx._ago.daysAgo({ n: Math.round(seconds / 86400).toString() }) :
		seconds >= 3600 ? i18n.tsx._ago.hoursAgo({ n: Math.round(seconds / 3600).toString() }) :
		seconds >= 60 ? i18n.tsx._ago.minutesAgo({ n: (~~(seconds / 60)).toString() }) :
		seconds >= 10 ? i18n.tsx._ago.secondsAgo({ n: (~~(seconds % 60)).toString() }) :
		seconds >= -3 ? i18n.ts._ago.justNow :
		seconds < -31536000 ? i18n.tsx._timeIn.years({ n: Math.round(-seconds / 31536000).toString() }) :
		seconds < -2592000 ? i18n.tsx._timeIn.months({ n: Math.round(-seconds / 2592000).toString() }) :
		seconds < -604800 ? i18n.tsx._timeIn.weeks({ n: Math.round(-seconds / 604800).toString() }) :
		seconds < -86400 ? i18n.tsx._timeIn.days({ n: Math.round(-seconds / 86400).toString() }) :
		seconds < -3600 ? i18n.tsx._timeIn.hours({ n: Math.round(-seconds / 3600).toString() }) :
		seconds < -60 ? i18n.tsx._timeIn.minutes({ n: (~~(-seconds / 60)).toString() }) :
		i18n.tsx._timeIn.seconds({ n: (~~(-seconds % 60)).toString() })
	);
});
</script>

<style lang="scss" module>
.old1 {
	color: var(--MI_THEME-warn);
}

.old1.old2 {
	color: var(--MI_THEME-error);
}
</style>
