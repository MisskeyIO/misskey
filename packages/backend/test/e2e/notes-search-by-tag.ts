/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as assert from 'node:assert';
import { beforeAll, describe, test } from 'vitest';
import { api, post, signup, type UserToken } from '../utils.js';
import type { NotesSearchByTagRequest } from 'misskey-js/entities.js';

async function searchIds(params: NotesSearchByTagRequest, viewer?: UserToken): Promise<string[]> {
	const res = await api('notes/search-by-tag', params, viewer);
	assert.strictEqual(res.status, 200);
	return res.body.map(note => note.id);
}

describe('notes/search-by-tag', () => {
	let author: UserToken;

	beforeAll(async () => {
		author = await signup();
	});

	test('正規化したタグを同じ配列内ではAND、配列間ではORで検索し、重複した結果を返さない', async () => {
		const left = await post(author, { text: '#alpha #beta' });
		const right = await post(author, { text: '#gamma #delta' });
		const both = await post(author, { text: '#alpha #beta #gamma #delta' });
		const partial = await post(author, { text: '#alpha #delta' });
		await post(author, { text: '#beta #gamma' });

		const group = ['ＡＬＰＨＡ', 'beta', 'BETA'];
		assert.deepStrictEqual(await searchIds({ query: [group] }), [both.id, left.id]);
		assert.deepStrictEqual(await searchIds({ query: [group, ['Gamma', 'ＤＥＬＴＡ']] }), [both.id, right.id, left.id]);
		assert.deepStrictEqual(await searchIds({ tag: 'ＡＬＰＨＡ' }), [partial.id, both.id, left.id]);
	});

	test('すべてのOR条件に公開範囲・ミュート・被ブロック・返信フィルターとページ指定を適用する', async () => {
		const [viewer, muted, blocker] = await Promise.all([signup(), signup(), signup()]);
		const first = await post(author, { text: '#red #blue' });
		const direct = await post(author, { text: '#green', visibility: 'specified', visibleUserIds: [viewer.id] });
		const reply = await post(author, { text: '#red #blue', replyId: first.id });
		await post(author, { text: 'private #green', visibility: 'followers' });
		await post(muted, { text: '#green' });
		await post(blocker, { text: '#green' });
		assert.strictEqual((await api('mute/create', { userId: muted.id }, viewer)).status, 204);
		assert.strictEqual((await api('blocking/create', { userId: viewer.id }, blocker)).status, 200);

		const query = [['red', 'blue'], ['green']];
		assert.deepStrictEqual(await searchIds({ query, reply: false }, viewer), [direct.id, first.id]);
		assert.deepStrictEqual(await searchIds({ query, sinceId: first.id }, viewer), [direct.id, reply.id]);
		assert.deepStrictEqual(await searchIds({ query, untilId: reply.id, limit: 1 }, viewer), [direct.id]);
	});
});
