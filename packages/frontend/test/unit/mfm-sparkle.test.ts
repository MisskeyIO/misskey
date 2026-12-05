/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test, vi } from 'vitest';
import { preferState } from '../setup.unit.js';
import type { Slots, VNode } from 'vue';
import MkMfm from '@/components/global/MkMfm.js';
import MkSparkle from '@/components/MkSparkle.vue';

test('reuses MFM children across particle updates and refreshes them when the text changes', () => {
	preferState.advancedMfm = true;
	preferState.animatedMfm = true;

	function sparkleSlot(text: string) {
		const tree = MkMfm({ text }, { emit: vi.fn() }) ?? expect.unreachable('Expected rendered MFM');
		const [sparkle] = tree.children as VNode[];
		expect(sparkle.type).toBe(MkSparkle);
		return (sparkle.children as Slots).default ?? expect.unreachable('Expected a sparkle slot');
	}

	const slot = sparkleSlot('$[sparkle **before**]');
	const [before] = slot();
	expect(before.children).toEqual(['before']);
	expect(slot()[0]).toBe(before);

	const [after] = sparkleSlot('$[sparkle **after**]')();
	expect(after.children).toEqual(['after']);
});
