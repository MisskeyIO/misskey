/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { defineComponent } from 'vue';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { afterEach, describe, expect, test, vi } from 'vitest';
import MkCodeEditor from '@/components/MkCodeEditor.vue';
import MkInput from '@/components/MkInput.vue';
import MkTextarea from '@/components/MkTextarea.vue';

vi.mock('@/components/MkCode.core.vue', () => ({
	default: defineComponent({ render: () => null }),
}));

afterEach(() => {
	cleanup();
});

const global = { directives: { 'adaptive-border': {} } };
const enterCodes = ['Enter', 'NumpadEnter'];

function requireElement<E extends Element>(el: E | null): E {
	if (!el) throw new Error('Missing element');
	return el;
}

describe('MkInput', () => {
	test.each(enterCodes)('emits enter on %s', async (code) => {
		const view = render(MkInput, { props: { modelValue: '' }, global });
		const input = requireElement(view.container.querySelector('input'));

		await fireEvent.keyDown(input, { key: 'Enter', code });

		expect(view.emitted('enter')).toHaveLength(1);
	});

	test.each(enterCodes)('does not emit enter on %s while the IME is composing', async (code) => {
		const view = render(MkInput, { props: { modelValue: '' }, global });
		const input = requireElement(view.container.querySelector('input'));

		await fireEvent.keyDown(input, { key: 'Enter', code, isComposing: true });
		await fireEvent.keyDown(input, { key: 'Process', code, keyCode: 229 });

		expect(view.emitted('enter')).toBeUndefined();
		expect(view.emitted('keydown')).toBeUndefined();
	});

	test('does not emit enter for other keys', async () => {
		const view = render(MkInput, { props: { modelValue: '' }, global });
		const input = requireElement(view.container.querySelector('input'));

		await fireEvent.keyDown(input, { key: 'a', code: 'KeyA' });

		expect(view.emitted('enter')).toBeUndefined();
		expect(view.emitted('keydown')).toHaveLength(1);
	});
});

describe('MkTextarea', () => {
	test.each(enterCodes)('emits enter on %s', async (code) => {
		const view = render(MkTextarea, { props: { modelValue: '' }, global });
		const textarea = requireElement(view.container.querySelector('textarea'));

		await fireEvent.keyDown(textarea, { key: 'Enter', code });

		expect(view.emitted('enter')).toHaveLength(1);
	});

	test.each(enterCodes)('does not emit enter on %s while the IME is composing', async (code) => {
		const view = render(MkTextarea, { props: { modelValue: '' }, global });
		const textarea = requireElement(view.container.querySelector('textarea'));

		await fireEvent.keyDown(textarea, { key: 'Enter', code, isComposing: true });
		await fireEvent.keyDown(textarea, { key: 'Process', code, keyCode: 229 });

		expect(view.emitted('enter')).toBeUndefined();
	});
});

describe('MkCodeEditor', () => {
	test.each(enterCodes)('inserts an indented newline and emits enter on %s', async (code) => {
		const view = render(MkCodeEditor, { props: { modelValue: '', lang: 'js' }, global });
		const textarea = requireElement(view.container.querySelector('textarea'));

		await fireEvent.update(textarea, '\tfoo');
		textarea.setSelectionRange(4, 4);
		await fireEvent.keyDown(textarea, { key: 'Enter', code });

		expect(textarea.value).toBe('\tfoo\n\t');
		expect(textarea.selectionStart).toBe(6);
		expect(view.emitted('enter')).toHaveLength(1);
	});

	test.each(enterCodes)('leaves the text alone on %s while the IME is composing', async (code) => {
		const view = render(MkCodeEditor, { props: { modelValue: '', lang: 'js' }, global });
		const textarea = requireElement(view.container.querySelector('textarea'));

		await fireEvent.update(textarea, '\tfoo');
		textarea.setSelectionRange(4, 4);
		await fireEvent.keyDown(textarea, { key: 'Enter', code, isComposing: true });
		await fireEvent.keyDown(textarea, { key: 'Process', code, keyCode: 229 });

		expect(textarea.value).toBe('\tfoo');
		expect(view.emitted('enter')).toBeUndefined();
	});
});
