/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

process.env.NODE_ENV = 'test';

import * as assert from 'assert';
import { describe, beforeAll, test } from 'vitest';
import { api, castAsError, signup } from '../utils.js';
import type * as misskey from 'misskey-js';

describe('Channel', () => {
	let alice: misskey.entities.SignupResponse;
	beforeAll(async () => {
		alice = await signup({ username: 'alice' });
	});

	describe('Follow', () => {
		let channel: misskey.entities.ChannelsCreateResponse;

		beforeAll(async () => {
			const res = await api('channels/create', { name: 'follow-test-channel' }, alice);
			channel = res.body;
		});

		test('フォローしているチャンネルを再度フォローするとALREADY_FOLLOWINGエラーになる', async () => {
			const res1 = await api('channels/follow', { channelId: channel.id }, alice);
			assert.strictEqual(res1.status, 204);

			const res2 = await api('channels/follow', { channelId: channel.id }, alice);
			assert.strictEqual(res2.status, 400);
			assert.strictEqual(castAsError(res2.body as any).error.code, 'ALREADY_FOLLOWING');
		});
	});

	test('channels/followed preserves the query order across pages and cursor directions', async () => {
		const follower = await signup({ username: 'user_1' });
		const channels: misskey.entities.ChannelsCreateResponse[] = [];
		for (const name of ['channel-1', 'channel-2', 'channel-3', 'channel-4']) {
			const res = await api('channels/create', { name }, alice);
			assert.strictEqual(res.status, 200);
			channels.push(res.body);
		}

		const [oldest, older, newer, newest] = channels.sort((a, b) => a.id.localeCompare(b.id));
		for (const channel of [newer, oldest, newest, older]) {
			const res = await api('channels/follow', { channelId: channel.id }, follower);
			assert.strictEqual(res.status, 204);
		}

		async function followedIds(params: misskey.Endpoints['channels/followed']['req']) {
			const res = await api('channels/followed', params, follower);
			assert.strictEqual(res.status, 200);
			return res.body.map(channel => channel.id);
		}

		const firstPage = await followedIds({ limit: 2 });
		assert.deepStrictEqual(firstPage, [newest.id, newer.id]);
		assert.deepStrictEqual(await followedIds({ limit: 2, untilId: firstPage[1] }), [older.id, oldest.id]);
		assert.deepStrictEqual(await followedIds({ sinceId: oldest.id, limit: 2 }), [older.id, newer.id]);
		assert.deepStrictEqual(await followedIds({ sinceId: oldest.id, untilId: newest.id }), [newer.id, older.id]);
		assert.deepStrictEqual(await followedIds({ sinceDate: Date.parse(oldest.createdAt) - 1, limit: 2 }), [oldest.id, older.id]);
		assert.deepStrictEqual(await followedIds({ untilDate: Date.parse(newest.createdAt) + 1, limit: 2 }), [newest.id, newer.id]);
	});
});
