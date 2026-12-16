/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { nextTick } from 'vue';
import MkSigninInput from '@/components/MkSignin.input.vue';
import { i18n } from '@/i18n.js';

vi.mock('@/os.js', () => ({}));

afterEach(cleanup);

function renderSigninInput() {
	const result = render(MkSigninInput, {
		global: {
			directives: { tooltip: {}, 'click-anime': {}, 'adaptive-border': {} },
		},
	});
	const field = () => {
		const el = result.getByTestId('signin-username').querySelector('input');
		if (el == null) throw new Error('username input not found');
		return el;
	};
	const form = () => {
		const el = field().form;
		if (el == null) throw new Error('signin form not found');
		return el;
	};
	const continueButton = () => result.getByTestId('signin-page-input-continue') as HTMLButtonElement;
	return { ...result, field, form, continueButton };
}

async function switchToEmailLogin(result: ReturnType<typeof renderSigninInput>) {
	await fireEvent.click(result.getByText(i18n.ts.emailAddressLogin));
	await nextTick();
}

async function typeValue(result: ReturnType<typeof renderSigninInput>, value: string) {
	await fireEvent.update(result.field(), value);
	await nextTick();
}

test('ユーザー名ログインではユーザー名用の書式制限を維持する', async () => {
	const result = renderSigninInput();
	expect(result.field().type).toBe('text');
	expect(result.field().getAttribute('pattern')).toBe('^[a-zA-Z0-9_]+$');

	await typeValue(result, 'user+tag');
	expect(result.field().checkValidity()).toBe(false);
	await typeValue(result, 'user_1');
	expect(result.field().checkValidity()).toBe(true);
});

test('メールアドレスログインに切り替えると email 入力になり独自の書式制限を外す', async () => {
	const result = renderSigninInput();
	await switchToEmailLogin(result);
	expect(result.field().type).toBe('email');
	expect(result.field().hasAttribute('pattern')).toBe(false);
});

test.each([
	'user+tag@example.com',
	'user-1@sub-domain.example',
])('記号を含むメールアドレス %s でログインを続行できる', async (email) => {
	const result = renderSigninInput();
	await switchToEmailLogin(result);
	await typeValue(result, email);

	expect(result.field().checkValidity()).toBe(true);
	expect(result.form().checkValidity()).toBe(true);
	expect(result.continueButton().disabled).toBe(false);

	await fireEvent.submit(result.form());
	expect(result.emitted('usernameSubmitted')).toEqual([[email]]);
});

test('メールアドレスの形式でない値では続行ボタンを無効のままにする', async () => {
	const result = renderSigninInput();
	await switchToEmailLogin(result);
	await typeValue(result, 'invalid-email');

	expect(result.continueButton().disabled).toBe(true);
	expect(result.field().checkValidity()).toBe(false);
});
