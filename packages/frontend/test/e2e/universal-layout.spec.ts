/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import assert from 'node:assert/strict';
import { test, expect } from './fixtures.js';
import { api } from './shared.js';
import { BASE_URL, registerUser, resetState, signIn } from './utils.js';
import type { Locator } from 'playwright';

test.use({ viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true, locale: 'ja-JP' });

test.beforeEach(async ({ page }) => {
	await resetState();
	const username = 'test_profile';
	const password = 'test_password';
	const user = await registerUser(username, password, true);
	await api(BASE_URL, 'i/registry/set', {
		i: user.token, scope: ['client', 'base'], key: 'accountSetupWizard', value: -1,
	});
	await signIn(page, username, password);
	await expect(page.getByTestId('signin')).toHaveCount(0);
	await page.goto(`/@${username}/notes?ui=universal`);
	await expect(page.getByTestId('profile-note-tabs')).toBeVisible();
});

async function bounds(locator: Locator) {
	const box = await locator.boundingBox();
	assert(box, `Expected visible bounds for ${locator}`);
	return box;
}

test('a short universal viewport compacts the footer while keeping its tap targets and safe area', async ({ page, context }) => {
	const menu = page.getByTestId('mobile-footer-menu');
	const main = page.locator('._pageScrollable').filter({ has: page.getByTestId('profile-note-tabs') });
	const buttons = menu.getByRole('button');
	await expect(menu).toBeVisible();
	const normalHeight = (await bounds(menu)).height;
	await page.setViewportSize({ width: 360, height: 401 });
	expect((await bounds(menu)).height).toBe(normalHeight);
	await page.setViewportSize({ width: 360, height: 400 });
	const shortHeight = (await bounds(menu)).height;
	expect(normalHeight - shortHeight).toBe(18);
	await expect(buttons).toHaveCount(5);
	for (const button of await buttons.all()) {
		const { width, height } = await bounds(button);
		expect(width).toBeGreaterThanOrEqual(48);
		expect(height).toBeGreaterThanOrEqual(48);
	}

	const cdp = await context.newCDPSession(page);
	await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: 24 } });
	await expect.poll(async () => (await bounds(menu)).height).toBe(shortHeight + 24);
	const { y, height } = await bounds(menu);
	const body = await bounds(main);
	expect(y + height).toBe(400);
	expect(body.y + body.height).toBe(y);

	await buttons.last().tap();
	const draft = page.getByTestId('post-form-text');
	await draft.focus();
	await expect(draft).toBeFocused();
	expect((await bounds(menu)).height).toBe(height);
	await page.setViewportSize({ width: 360, height: 640 });
	expect((await bounds(menu)).height).toBe(normalHeight + 24);
});

test('profile note filters stay on one line and remain reachable at 200% text size', async ({ page }) => {
	await page.setViewportSize({ width: 360, height: 310 });
	const row = page.getByTestId('profile-note-tabs');
	const featured = row.getByRole('button', { name: 'ハイライト', exact: true });
	const notes = row.getByRole('button', { name: 'ノート', exact: true });
	const all = row.getByRole('button', { name: '全て', exact: true });
	const files = row.getByRole('button', { name: 'ファイル付き', exact: true });
	const overflow = () => row.evaluate(el => el.scrollWidth - el.clientWidth);
	const fontSize = () => featured.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
	const fullTab = { ratio: 0.99 };

	await expect(all).toHaveAttribute('aria-pressed', 'true');
	expect(await overflow()).toBe(0);
	const normalFontSize = await fontSize();
	await files.tap();
	await expect(files).toHaveAttribute('aria-pressed', 'true');
	await page.locator('html').evaluate(el => {
		el.style.fontSize = `${2 * parseFloat(getComputedStyle(el).fontSize)}px`;
	});

	expect(await fontSize()).toBeCloseTo(2 * normalFontSize);
	expect(await overflow()).toBeGreaterThan(0);
	await expect(files).toBeInViewport(fullTab);
	const labelLines = await row.getByRole('button').evaluateAll(buttons => buttons.map(button => {
		const range = button.ownerDocument.createRange();
		range.selectNodeContents(button);
		return Array.from(range.getClientRects(), rect => rect.top);
	}));
	expect(labelLines).toHaveLength(4);
	for (const lines of labelLines) {
		expect(lines).toHaveLength(1);
		expect(lines[0]).toBe(labelLines[0][0]);
	}

	await files.focus();
	for (const button of [all, notes, featured]) {
		await page.keyboard.press('Shift+Tab');
		await expect(button).toBeFocused();
		await expect(button).toBeInViewport(fullTab);
	}
	await page.keyboard.press('Enter');
	await expect(featured).toHaveAttribute('aria-pressed', 'true');
	await expect(files).not.toBeInViewport(fullTab);
	await files.tap();
	await expect(files).toHaveAttribute('aria-pressed', 'true');
	await expect(files).toBeInViewport(fullTab);
});
