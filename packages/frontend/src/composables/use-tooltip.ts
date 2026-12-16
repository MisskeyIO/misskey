/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { watch, onBeforeUnmount } from 'vue';
import type { Ref } from 'vue';
import { createTooltipTrigger } from '@/utility/tooltip-trigger.js';

export function useTooltip(
	elRef: Ref<HTMLElement | { $el: HTMLElement } | null | undefined>,
	onShow: (showing: Ref<boolean>) => void,
	delay = 300,
): void {
	// タップ直後にブラウザーが発火する互換 mouseover で再表示しない。
	let shouldIgnoreMouseover = false;

	const stop = watch(elRef, (target, _, onCleanup) => {
		const el = target instanceof Element ? target : target?.$el;
		if (!(el instanceof Element)) return;

		const trigger = createTooltipTrigger(el, onShow, delay);
		const controller = new AbortController();
		const options = { passive: true, signal: controller.signal };

		el.addEventListener('mouseover', () => {
			if (!shouldIgnoreMouseover) trigger.start();
		}, options);
		el.addEventListener('mouseleave', trigger.leave, options);
		el.addEventListener('touchstart', () => {
			shouldIgnoreMouseover = true;
			trigger.start(true);
		}, options);
		el.addEventListener('touchend', trigger.leave, options);
		el.addEventListener('touchcancel', trigger.touchCancel, options);
		el.addEventListener('click', trigger.dismiss, options);

		onCleanup(() => {
			trigger.dismiss();
			controller.abort();
		});
	}, {
		immediate: true,
		flush: 'post',
	});

	onBeforeUnmount(stop);
}
