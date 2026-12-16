/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { shallowRef, computed } from 'vue';
import { createVisibilityAwareInterval } from '@@/js/interval.js';
import type { Ref } from 'vue';
import { checkRelativeTimeClock } from '@/utility/relative-time-clock.js';

const clock = shallowRef({ timestamp: Date.now() });

export const TIME_UPDATE_INTERVAL = 10000; // 10秒

/**
 * 精度が求められないが定期的に更新しないといけない時計で使用（10秒に一度更新）。
 * tickを各コンポーネントで行うのではなく、ここで一括して行うことでパフォーマンスを改善する。
 *
 * ※ マウント前の時刻を返す可能性があるため、通常は`useLowresTime`を使用する
*/
export const lowresTime = computed(() => clock.value.timestamp);

/**
 * 精度が求められないが定期的に更新しないといけない時計で使用（10秒に一度更新）。
 * tickを各コンポーネントで行うのではなく、ここで一括して行うことでパフォーマンスを改善する。
 *
 * 最初のtickまでは呼び出し時の時刻を返す。refreshOnが変わった場合も次のtickまで現在時刻を使う。
 */
export function useLowresTime(refreshOn?: Ref<unknown>) {
	let sampledTick = clock.value;
	let sampledValue = refreshOn?.value;
	let now = Date.now();

	return computed(() => {
		const tick = clock.value;
		const value = refreshOn?.value;
		if (!Object.is(value, sampledValue)) {
			sampledValue = value;
			sampledTick = tick;
			now = Date.now();
		}
		return tick === sampledTick ? now : tick.timestamp;
	});
}

createVisibilityAwareInterval(() => {
	const timestamp = Date.now();
	checkRelativeTimeClock(timestamp);
	clock.value = { timestamp };
}, TIME_UPDATE_INTERVAL, { immediate: true });
