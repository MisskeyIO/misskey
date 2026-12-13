/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { api, assertOk, postNote, registerUser, resetState, signupThroughUi, visitHome } from '../../../../packages/frontend/test/e2e/shared';
import { sleep } from './server';
import type { RegisteredUser } from '../../../../packages/frontend/test/e2e/shared';
import type { HeadlessChromeController } from './controller';

export const scenarioDescription = 'fresh browser signup with setup marked complete, first timeline note, after the note becomes visible';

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
	await page.route('https://api.pwnedpasswords.com/range/*', route => route.fulfill({ body: '' }), { times: 1 });
	// 初期設定はスキップできないため、登録後の自動ログインより先にテストユーザーの設定を保存する。
	await page.route(`${baseUrl}/api/signup`, async route => {
		const response = await route.fetch();
		assertOk(response.status(), '/api/signup');
		const user = await response.json() as RegisteredUser;
		await api(baseUrl, 'i/registry/set', {
			i: user.token,
			scope: ['client', 'base'],
			key: 'accountSetupWizard',
			value: -1,
		});
		await route.fulfill({ response });
	}, { times: 1 });
	await signupThroughUi(page, { username: 'alice', password: crypto.randomUUID() });
	await postNote(page, noteText, 10_000);

	// 投稿直後の非同期処理が落ち着いてから計測したいので少し待つ
	await sleep(1000);
}
