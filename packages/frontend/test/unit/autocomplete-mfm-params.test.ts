/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { cleanup, render } from '@testing-library/vue';
import { MFM_PARAMS, MFM_TAGS } from '@@/js/const.js';
import type { Ref } from 'vue';

type PopupProps = { type: string; q: Ref<unknown> };
type PopupEvents = { done: (res: { type: string; value: string }) => void };

const popupMock = vi.hoisted(() => vi.fn());

vi.mock('@/os.js', () => ({
	popup: popupMock,
	claimZIndex: () => 1000,
}));

import { Autocomplete, getMfmParamSuggestions, parseMfmParamQuery, replaceMfmParams } from '@/utility/autocomplete.js';
import MkAutocomplete from '@/components/MkAutocomplete.vue';
import { components } from '@/components/index.js';
import { directives } from '@/directives/index.js';

describe('parseMfmParamQuery', () => {
	test('小数点を含むパラメータでもタグ名を正しく取り出す', () => {
		expect(parseMfmParamQuery('$[position.y=-0.5')).toEqual({ tag: 'position', params: ['y=-0.5'] });
		expect(parseMfmParamQuery('$[scale.x=1.5,y')).toEqual({ tag: 'scale', params: ['x=1.5', 'y'] });
		expect(parseMfmParamQuery('text $[position.x=0.5,y=1.2')).toEqual({ tag: 'position', params: ['x=0.5', 'y=1.2'] });
	});

	test('数字を含むタグ名と空のパラメータを扱える', () => {
		expect(parseMfmParamQuery('$[x2.')).toEqual({ tag: 'x2', params: [''] });
		expect(parseMfmParamQuery('$[spin.speed=1s,')).toEqual({ tag: 'spin', params: ['speed=1s', ''] });
	});

	test('MFM パラメータの入力中でなければ null を返す', () => {
		expect(parseMfmParamQuery('$[position')).toBeNull();
		expect(parseMfmParamQuery('$[position.x=1 text')).toBeNull();
		expect(parseMfmParamQuery('$[x2.foo]bar')).toBeNull();
		expect(parseMfmParamQuery('price 0.5')).toBeNull();
		expect(parseMfmParamQuery('$3.5')).toBeNull();
	});
});

describe('getMfmParamSuggestions', () => {
	test('既知のタグでは入力中のパラメータで前方一致させる', () => {
		expect(getMfmParamSuggestions('position', '')).toEqual(['x=', 'y=']);
		expect(getMfmParamSuggestions('position', 'y')).toEqual(['y=']);
		expect(getMfmParamSuggestions('position', 'y=-0.5')).toEqual([]);
	});

	test('未知のタグやプロトタイプのキーでも例外を投げず空配列を返す', () => {
		for (const tag of ['position.y=-0', 'unknown', 'toString', '__proto__', 'constructor', '']) {
			expect(getMfmParamSuggestions(tag, '')).toEqual([]);
			expect(getMfmParamSuggestions(tag, 'a')).toEqual([]);
		}
	});

	test('MFM_TAGS のすべてのタグに MFM_PARAMS の定義がある', () => {
		for (const tag of MFM_TAGS) {
			expect(Object.hasOwn(MFM_PARAMS, tag), tag).toBe(true);
			expect(() => getMfmParamSuggestions(tag, 'a')).not.toThrow();
		}
		expect(getMfmParamSuggestions('sparkle', 'a')).toEqual([]);
	});
});

describe('replaceMfmParams', () => {
	test('小数点を含む先行パラメータを壊さずに置き換える', () => {
		expect(replaceMfmParams('$[position.x=0.5,y', 'x=0.5,y=')).toBe('$[position.x=0.5,y=');
		expect(replaceMfmParams('a $[scale.x=1.5,y=0.', 'x=1.5,y=')).toBe('a $[scale.x=1.5,y=');
	});

	test('MFM パラメータの入力中でなければ null を返す', () => {
		expect(replaceMfmParams('$[position x', 'x=')).toBeNull();
	});
});

describe('Autocomplete (MFM パラメータ)', () => {
	let textarea: HTMLTextAreaElement;
	let textRef: Ref<string | number | null>;
	let autocomplete: Autocomplete;

	function type(text: string) {
		textarea.value = text;
		textarea.setSelectionRange(text.length, text.length);
		textarea.dispatchEvent(new Event('input'));
	}

	function lastPopup() {
		const call = popupMock.mock.lastCall;
		if (call == null) return expect.unreachable('Expected the suggestion popup to open');
		const [, props, events] = call as [unknown, PopupProps, PopupEvents];
		return { props, events };
	}

	beforeEach(() => {
		popupMock.mockReset();
		popupMock.mockReturnValue({ dispose: vi.fn() });
		textarea = document.createElement('textarea');
		document.body.appendChild(textarea);
		textRef = ref<string | number | null>('');
		autocomplete = new Autocomplete(textarea, textRef);
	});

	afterEach(() => {
		autocomplete.detach();
		textarea.remove();
	});

	test('小数点を含む入力でタグ名を position として候補を開く', () => {
		type('$[position.y=-0.5');

		const { props } = lastPopup();
		expect(props.type).toBe('mfmParam');
		expect(props.q.value).toEqual({ tag: 'position', params: ['y=-0.5'] });
	});

	test('補完しても小数部と先行パラメータが壊れない', async () => {
		type('$[position.x=0.5,y');

		const { props, events } = lastPopup();
		expect(props.q.value).toEqual({ tag: 'position', params: ['x=0.5', 'y'] });

		events.done({ type: 'mfmParam', value: 'x=0.5,y=' });
		expect(textRef.value).toBe('$[position.x=0.5,y=');

		textarea.value = String(textRef.value);
		await nextTick();
		expect(textarea.selectionStart).toBe('$[position.x=0.5,y='.length);
	});
});

describe('MkAutocomplete (MFM パラメータ)', () => {
	let textarea: HTMLTextAreaElement;

	// 候補の算出はマウント後の nextTick で走るため、その完了と再描画を待つ
	async function renderMfmParam(tag: string, query: string) {
		const result = render(MkAutocomplete, {
			props: { type: 'mfmParam', q: { tag, params: [query] }, textarea, close: vi.fn(), x: 0, y: 0 },
			global: { directives, components },
		});
		await nextTick();
		await nextTick();
		return result;
	}

	beforeEach(() => {
		textarea = document.createElement('textarea');
		document.body.appendChild(textarea);
	});

	afterEach(() => {
		cleanup();
		textarea.remove();
	});

	test('既知のタグではパラメータ候補を描画する', async () => {
		const { queryAllByRole } = await renderMfmParam('position', '');

		expect(queryAllByRole('listitem').map(item => item.textContent)).toEqual(['x=', 'y=']);
	});

	test.each(['', 'a'])('未知のタグ (入力 "%s") でも TypeError にならず候補なしで描画する', async (query) => {
		const { container, queryAllByRole } = await renderMfmParam('unknown', query);

		expect(container.firstElementChild).not.toBeNull();
		expect(queryAllByRole('listitem')).toEqual([]);
	});
});
