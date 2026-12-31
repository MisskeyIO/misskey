/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { computed } from 'vue';
import { url } from '@@/js/config.js';
import { useLowresTime } from '@/composables/use-lowres-time.js';
import { $i } from '@/i.js';
import { getRelativeTimeOffset } from '@/utility/relative-time-clock.js';

// Discovery only. Leave authorization and collection to the recap page.
export function useRecapBanner() {
	const period = window.document.querySelector<HTMLMetaElement>('meta[name="misskey:recap:2026"]')?.content.split('/').map(Number);
	if (url !== 'https://misskey.io' || period?.length !== 2 || !period.every(t => Number.isSafeInteger(t) && t > 0)) return computed(() => false);
	const [opensAt, closesAt] = period;
	const offset = computed(getRelativeTimeOffset);
	const now = useLowresTime(offset);
	return computed(() => {
		if (!$i || $i.host != null || $i.isBot || $i.isDeleted || $i.isSuspended || $i.movedTo) return false;
		const time = now.value + offset.value;
		return time >= opensAt && time < closesAt;
	});
}
