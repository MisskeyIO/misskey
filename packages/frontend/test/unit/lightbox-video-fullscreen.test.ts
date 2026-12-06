/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { expect, test } from 'vitest';
import { parse } from 'vue/compiler-sfc';
import { compileString } from 'sass-embedded';
import lightboxItem from '@/components/MkLightbox.item.vue?raw';

test('全画面の動画にはビューアー内の中央寄せ用の移動を適用しない', () => {
	const { descriptor } = parse(lightboxItem);
	const stylesheet = new CSSStyleSheet();
	stylesheet.replaceSync(compileString(descriptor.styles[0].content).css);

	const fullscreenRule = Array.from(stylesheet.cssRules)
		.filter(rule => rule instanceof CSSStyleRule)
		.find(rule => rule.selectorText === '.video:fullscreen');
	expect(fullscreenRule?.style.getPropertyValue('translate')).toBe('none');
});
