/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { devices } from '@playwright/test';
import { test, expect } from './fixtures.js';
import { api } from './shared.js';
import { BASE_URL, registerUser, resetState, signIn } from './utils.js';
import type { RegisteredUser } from './utils.js';

const portrait = { width: 390, height: 844 };
const landscape = { width: portrait.height, height: portrait.width };
const short = { width: portrait.width, height: 320 };
const insets = { top: 59, bottom: 34 };
const { hasTouch, isMobile, userAgent, deviceScaleFactor } = devices['Pixel 7'];
let user: RegisteredUser;

test.use({ hasTouch, isMobile, userAgent, deviceScaleFactor, viewport: portrait });

test.beforeEach(async ({ page, context }) => {
	await resetState();
	const username = 'test_safe_area';
	const password = 'test_password';
	user = await registerUser(username, password, true);
	await api(BASE_URL, 'i/registry/set', {
		i: user.token, scope: ['client', 'base'], key: 'accountSetupWizard', value: -1,
	});
	await signIn(page, username, password);
	await expect(page.getByTestId('signin')).toHaveCount(0);

	const cdp = await context.newCDPSession(page);
	await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
	await page.goto('/?ui=universal');
});

for (const { name, viewport } of [
	{ name: '縦長の画面', viewport: null },
	{ name: '横向きから縦長に戻した画面', viewport: landscape },
	{ name: '短いビューポートから元の高さに戻した画面', viewport: short },
]) {
	test(`${name}で、長い本文を入力して投稿ボタンをタップできる`, async ({ page }) => {
		const footer = page.getByTestId('mobile-footer-menu');
		await expect(page.locator('html')).toHaveCSS('--MI-safeAreaTop', `${insets.top}px`);
		await expect(footer).toHaveCSS('padding-bottom', `${insets.bottom}px`);
		await footer.locator('button:has(i.ti-pencil)').tap();

		const textarea = page.getByTestId('post-form-text');
		const text = Array.from({ length: 24 }, (_, index) => `Test note line ${index + 1}`).join('\n');
		await textarea.fill(text);
		await expect.poll(() => textarea.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(short.height);

		if (viewport != null) {
			await page.setViewportSize(viewport);
			await expect.poll(() => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))).toEqual(viewport);
			await page.setViewportSize(portrait);
			await expect.poll(() => page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))).toEqual(portrait);
		}

		await expect(textarea).toHaveValue(text);
		const submit = page.getByTestId('post-form-submit');
		const header = page.locator('header').filter({ has: submit });
		await expect(submit).toBeEnabled();
		await expect.poll(async () => (await header.boundingBox())?.y).toBeGreaterThanOrEqual(insets.top);
		const box = await submit.boundingBox();
		if (box == null) throw new Error('投稿ボタンの座標を取得できませんでした');
		expect(box.y).toBeGreaterThanOrEqual(insets.top);
		expect(box.y + box.height).toBeLessThanOrEqual(portrait.height - insets.bottom);

		// 自動スクロールを挟まず、画面に表示されている位置をタップする。
		const [response] = await Promise.all([
			page.waitForResponse(res => new URL(res.url()).pathname === '/api/notes/create' && res.request().method() === 'POST'),
			page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2),
		]);
		expect(response.ok()).toBe(true);
		expect(response.request().postDataJSON()).toMatchObject({ text });
		const notes = await api(BASE_URL, 'users/notes', { i: user.token, userId: user.id });
		expect(notes).toMatchObject([{ userId: user.id, text }]);
		await expect(textarea).toHaveCount(0);
	});
}
