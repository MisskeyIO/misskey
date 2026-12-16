/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { api, postNote, registerUser, resetState, signupThroughUi, visitHome, type RegisteredUser } from '../../../../packages/frontend/test/e2e/shared';
import { sleep } from './server';
import type { HeadlessChromeController } from './controller';

export const scenarioDescription = 'fresh browser signup, first timeline note, after the note becomes visible';

/**
 * 各ラウンドを同じ初期状態から始めるため、DBを消して管理者だけ作り直す。
 */
export async function prepareInstance(baseUrl: string) {
	await resetState(baseUrl);
	await registerUser(baseUrl, 'admin', 'admin1234', true);
}

export async function runSignupAndPostScenario(chrome: HeadlessChromeController, baseUrl: string) {
	const page = chrome.page;
	const noteText = `Frontend browser metrics ${Date.now()}`;

	await visitHome(page, baseUrl);
	// 登録時の漏えいチェックだけを固定し、外部サービスの状態を計測に持ち込まない。
	await page.route('https://api.pwnedpasswords.com/range/*', route => route.fulfill({ body: '' }), { times: 1 });
	// 初期設定は閉じられないため、新規テストユーザーの初回ログイン前に投稿E2Eと同じ設定を保存する。
	await page.route(`${baseUrl}/api/signup`, async route => {
		const response = await route.fetch({ maxRedirects: 0 });
		if (response.ok() && response.status() !== 204) {
			const user = await response.json() as RegisteredUser;
			await api(baseUrl, 'i/registry/set', {
				i: user.token, scope: ['client', 'base'], key: 'accountSetupWizard', value: -1,
			});
		}
		await route.fulfill({ response });
	}, { times: 1 });
	await signupThroughUi(page, { username: 'alice', password: 'Test-signup-2026!' });
	await postNote(page, noteText, 10_000);

	// 投稿直後の非同期処理が落ち着いてから計測したいので少し待つ
	await sleep(1000);
}
