/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, describe, expect, test } from 'vitest';
import { h, render } from 'vue';
import { preferState } from '../setup.unit.js';
import MkMfm from '@/components/global/MkMfm.js';

function renderMfm(text: string): HTMLElement {
	const container = document.createElement('div');
	render(h(MkMfm, { text }), container);
	return container;
}

describe('MFM $[position]', () => {
	const initialAdvancedMfm = preferState.advancedMfm;

	afterEach(() => {
		preferState.advancedMfm = initialAdvancedMfm;
	});

	test('renders only the children when advanced MFM is disabled', () => {
		preferState.advancedMfm = false;
		const el = renderMfm('$[position.x=1,y=2 hello]');

		expect(el.textContent).toBe('hello');
		expect(el.innerHTML).not.toContain('translateX');
	});

	test('does not leak raw syntax for nested positions when advanced MFM is disabled', () => {
		preferState.advancedMfm = false;
		const el = renderMfm('$[position.x=1 $[position.y=2 nested]]');

		expect(el.textContent).toBe('nested');
		expect(el.innerHTML).not.toContain('translateX');
	});

	test('applies the translation when advanced MFM is enabled', () => {
		preferState.advancedMfm = true;
		const el = renderMfm('$[position.x=1.5,y=-2 hello]');

		expect(el.textContent).toBe('hello');
		const positioned = Array.from(el.querySelectorAll('span'))
			.find(span => span.style.transform === 'translateX(1.5em) translateY(-2em)');
		expect(positioned?.textContent).toBe('hello');
	});
});
