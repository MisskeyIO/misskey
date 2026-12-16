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

	test('正規化後に検索対象外のタグを含む条件は空配列を返し、併記時は tag を優先する', async () => {
		const tag = 'sampletag';
		const excludedTag = '100％';
		const note = await post(author, { text: `#${tag}` });

		for (const params of [
			{ tag: excludedTag },
			{ query: [[tag, excludedTag]] },
			{ query: [[tag], [excludedTag]] },
			{ tag: excludedTag, query: [[tag]] },
		]) {
			const res = await api('notes/search-by-tag', params);
			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(res.body, []);
		}

		assert.deepStrictEqual(await searchIds({ tag, query: [[excludedTag]] }), [note.id]);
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

	test('単一タグの先頭ページを除外後の結果で満たし、検索条件とカーソルに沿って返す', async () => {
		const [viewer, muted, blocker, followed] = await Promise.all([signup(), signup(), signup(), signup()]);
		assert.strictEqual((await api('mute/create', { userId: muted.id }, viewer)).status, 204);
		assert.strictEqual((await api('blocking/create', { userId: viewer.id }, blocker)).status, 200);
		assert.strictEqual((await api('following/create', { userId: followed.id }, viewer)).status, 200);

		const tag = 'firstpagefill';
		const sparseTag = 'firstpagesparse';
		const emptyTag = 'firstpagehidden';
		const text = `#${tag}`;
		const pageSize = 10;
		const oldest = await post(author, { text: `oldest ${text} #${sparseTag}` });
		const nextOldest = await post(author, { text: `next ${text} #${sparseTag}` });
		const visibleIds = [oldest.id, nextOldest.id];
		for (let index = 0; index < 7; index++) {
			visibleIds.push((await post(author, { text: `note ${index} ${text}` })).id);
		}
		visibleIds.push((await post(author, { text, visibility: 'home' })).id);
		visibleIds.push((await post(author, { text, visibility: 'specified', visibleUserIds: [viewer.id] })).id);
		visibleIds.push((await post(followed, { text, visibility: 'followers' })).id);

		const excludedText = `${text} #${sparseTag} #${emptyTag}`;
		await post(author, { text: excludedText, visibility: 'specified', visibleUserIds: [followed.id] });
		await post(author, { text: excludedText, visibility: 'followers' });
		await post(blocker, { text: excludedText });
		for (let index = 0; index < pageSize - 3; index++) {
			await post(muted, { text: `muted ${index} ${excludedText}` });
		}
		const reply = await post(author, { text, replyId: oldest.id });
		const quote = await post(author, { text, renoteId: oldest.id });

		const newestFirst = visibleIds.toReversed();
		assert.deepStrictEqual(await searchIds({ tag }, viewer), [quote.id, reply.id, ...newestFirst.slice(0, pageSize - 2)]);

		const filtered = { tag, reply: false, renote: false };
		const firstPage = await searchIds(filtered, viewer);
		assert.deepStrictEqual(firstPage, newestFirst.slice(0, pageSize));
		const boundary = firstPage[pageSize - 1];
		assert.deepStrictEqual(await searchIds({ ...filtered, untilId: boundary }, viewer), [nextOldest.id, oldest.id]);
		assert.deepStrictEqual(await searchIds({ ...filtered, sinceId: boundary }, viewer), newestFirst.slice(0, pageSize - 1).toReversed());

		assert.deepStrictEqual(await searchIds({ tag: sparseTag }, viewer), [nextOldest.id, oldest.id]);
		assert.deepStrictEqual(await searchIds({ tag: emptyTag }, viewer), []);
	});
});
