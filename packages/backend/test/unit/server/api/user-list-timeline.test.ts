/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { ChannelMutingService } from '@/core/ChannelMutingService.js';
import { FanoutTimelineEndpointService } from '@/core/FanoutTimelineEndpointService.js';
import { IdService } from '@/core/IdService.js';
import { QueryService } from '@/core/QueryService.js';
import ActiveUsersChart from '@/core/chart/charts/active-users.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { MiChannel } from '@/models/Channel.js';
import { MiChannelMuting } from '@/models/ChannelMuting.js';
import { MiDriveFile } from '@/models/DriveFile.js';
import { MiNote } from '@/models/Note.js';
import { MiUser } from '@/models/User.js';
import { MiUserList } from '@/models/UserList.js';
import { MiUserListMembership } from '@/models/UserListMembership.js';
import UserListTimeline from '@/server/api/endpoints/notes/user-list-timeline.js';
import type { MiLocalUser } from '@/models/User.js';
import type { TestingModule } from '@nestjs/testing';
import type { DataSource } from 'typeorm';

describe('リストタイムラインのDB取得', () => {
	let app: TestingModule;
	let db: DataSource;
	let endpoint: UserListTimeline;
	let viewer: MiLocalUser;
	const listId = 'list1';

	beforeAll(async () => {
		app = await Test.createTestingModule({ imports: [GlobalModule, CoreModule] }).compile();
		await app.init();
		db = app.get(DI.db);
		endpoint = new UserListTimeline(
			{ ...app.get(DI.meta), enableFanoutTimeline: false },
			app.get(DI.notesRepository), app.get(DI.userListsRepository), app.get(DI.userListMembershipsRepository),
			app.get(NoteEntityService), app.get(ActiveUsersChart), app.get(IdService),
			app.get(FanoutTimelineEndpointService), app.get(QueryService), app.get(ChannelMutingService),
		);

		await db.getRepository(MiUser).insert(['viewer', 'member', 'second', 'other'].map(id => ({ id, username: id, usernameLower: id })));
		viewer = await db.getRepository(MiUser).findOneByOrFail({ id: 'viewer' }) as MiLocalUser;
		await db.getRepository(MiUserList).insert({ id: listId, userId: viewer.id, name: 'list' });
		await db.getRepository(MiUserListMembership).insert(['member', 'second'].map(userId => ({
			id: `list-${userId}`, userListId: listId, userListUserId: viewer.id, userId,
		})));
		await db.getRepository(MiDriveFile).insert(['member', 'second', 'other'].map(userId => ({
			id: `file-${userId}`, userId, md5: '00000000000000000000000000000000',
			name: 'photo.jpg', type: 'image/jpeg', size: 1, storedInternal: false,
			url: `https://example.com/${userId}/photo.jpg`,
		})));
		await db.getRepository(MiNote).insert([
			{ id: '0001', userId: 'member', text: 'start', visibility: 'public' },
			{ id: '0002', userId: 'member', text: 'private', visibility: 'followers' },
			{ id: '0003', userId: 'member', text: 'private', visibility: 'followers' },
			{ id: '0004', userId: 'member', text: 'private', visibility: 'followers' },
			{ id: '0005', userId: 'second', text: 'visible', visibility: 'public', fileIds: ['file-second'] },
			{ id: '0006', userId: 'member', text: 'visible', visibility: 'public' },
			{ id: '0007', userId: 'member', text: 'private', visibility: 'followers', fileIds: ['file-member'] },
			{ id: '0008', userId: 'other', text: 'outside', visibility: 'public', fileIds: ['file-other'] },
		]);
	});

	afterAll(async () => {
		await app.close();
	});

	test('IDから日時を読み取れなくてもID範囲と新着順を保つ', async () => {
		const parse = vi.spyOn(app.get(IdService), 'parse').mockImplementationOnce(() => {
			throw new Error('Unknown timestamp');
		});
		const result = await endpoint.exec({ listId, sinceId: '0001', limit: 2 }, viewer, null);
		expect(parse).toHaveBeenCalledWith('0001');
		expect(result.map((note: { id: string }) => note.id)).toEqual(['0005', '0006']);
	});

	test('チャンネルをミュートすると投稿とそのリノートを除いてページを補充する', async () => {
		const channelId = 'channel1';
		const otherList = 'list2';
		await db.getRepository(MiUserList).insert({ id: otherList, userId: viewer.id, name: 'channels' });
		await db.getRepository(MiUserListMembership).insert({
			id: 'membership2', userListId: otherList, userListUserId: viewer.id, userId: 'other',
		});
		await db.getRepository(MiChannel).insert({ id: channelId, name: 'channel' });
		await db.getRepository(MiNote).insert([
			{ id: '0010', userId: 'other', text: 'before', visibility: 'public' },
			{ id: '0011', userId: 'other', text: 'in channel', visibility: 'public', channelId },
			{ id: '0012', userId: 'other', visibility: 'public', renoteId: '0011', renoteUserId: 'other', renoteChannelId: channelId },
			{ id: '0013', userId: 'other', text: 'after', visibility: 'public' },
		]);

		async function readPage(params: { sinceId?: string; untilId?: string; limit: number }) {
			const notes: Pick<MiNote, 'id'>[] = await endpoint.exec({ listId: otherList, ...params }, viewer, null);
			return notes.map(note => note.id);
		}

		const latest = { limit: 2 };
		const newer = { sinceId: '0010', limit: 1 };
		const past = { untilId: '0013', limit: 1 };
		expect(await readPage(newer)).toEqual(['0011']);
		expect(await readPage(past)).toEqual(['0012']);

		const mutings = db.getRepository(MiChannelMuting);
		await mutings.insert({ id: 'mute1', userId: viewer.id, channelId });
		try {
			expect(await readPage(latest)).toEqual(['0013', '0010']);
			expect(await readPage(newer)).toEqual(['0013']);
			expect(await readPage(past)).toEqual(['0010']);
		} finally {
			await mutings.delete({ id: 'mute1' });
		}
	});

	test.each([
		{ name: '先読みの結果が足りない', params: { sinceId: '0001' }, ids: ['0005', '0006'], queries: ['candidates', 'members'] },
		{ name: '先読みの候補が全件非公開で後続に表示できる新着がある', params: { sinceId: '0001', limit: 1 }, ids: ['0005'], queries: ['candidates', 'probe', 'members'] },
		{ name: '先読みでページが埋まる', params: { sinceId: '0002' }, ids: ['0005', '0006'], queries: ['candidates'] },
		{ name: '先読みの範囲に新着が収まる', params: { sinceId: '0005' }, ids: ['0006'], queries: ['candidates'] },
		{ name: '新着が全件非公開', params: { sinceId: '0006' }, ids: [], queries: ['candidates', 'probe', 'members'] },
		{ name: 'リスト外にだけ新着', params: { sinceId: '0007' }, ids: [], queries: ['candidates', 'probe'] },
		{ name: '直近の更新確認', params: { sinceDate: Date.now() - 5000 }, ids: [], queries: ['direct'] },
		{ name: '最新ページ', params: {}, ids: ['0006', '0005'], queries: ['direct'] },
		{ name: '過去ページ', params: { untilId: '0006' }, ids: ['0005', '0001'], queries: ['candidates', 'members'] },
		{ name: '過去ページの先読みで埋まる', params: { untilId: '0008' }, ids: ['0006', '0005'], queries: ['candidates'] },
		{ name: 'リストの最初の投稿より前', params: { untilId: '0001' }, ids: [], queries: ['candidates', 'probe'] },
		{ name: '上下両端が近い', params: { sinceId: '0001', untilId: '0006' }, ids: ['0005'], queries: ['direct'] },
		{ name: '上下両端が離れている', params: { sinceId: '0001', untilDate: Date.now() - 5000 }, ids: ['0006', '0005'], queries: ['candidates'] },
		{ name: 'ファイル付きの最新ページ', params: { withFiles: true }, ids: ['0005'], queries: ['direct'] },
		{ name: 'ファイル付きの直近の更新確認', params: { sinceDate: Date.now() - 5000, withFiles: true }, ids: [], queries: ['direct'] },
		{ name: 'ファイル付きで上下両端が近い', params: { sinceId: '0001', untilId: '0006', withFiles: true }, ids: ['0005'], queries: ['direct'] },
		{ name: 'ファイル付きの過去ページ', params: { untilId: '0006', withFiles: true }, ids: ['0005'], queries: ['direct'] },
		{ name: 'ファイル付きの新着がない', params: { sinceId: '0005', withFiles: true }, ids: [], queries: ['direct'] },
	] as const)('$name のページを取得するSQLの形状', async ({ params, ids, queries }) => {
		const sql = vi.spyOn(db.logger, 'logQuery');
		const { limit = 2 } = params;
		const result = await endpoint.exec({ listId, ...params, limit }, viewer, null);
		expect(result.map((note: { id: string }) => note.id)).toEqual(ids);
		const reads = sql.mock.calls.filter(([q]) => q.includes('FROM "note"'));
		expect(reads).toHaveLength(queries.length);
		const order = ('sinceId' in params || 'sinceDate' in params) && !('untilId' in params || 'untilDate' in params) ? 'ASC' : 'DESC';

		for (const [index, shape] of queries.entries()) {
			const [statement] = reads[index];
			if (shape === 'probe') {
				expect(statement).toContain('SELECT unnest(ARRAY(SELECT "candidate"."id"');
				expect(statement).toMatch(new RegExp(`"candidate"\\."id" ${order === 'ASC' ? '>' : '<'} \\$\\d+ AND "candidate"\\."userId" = "membership"\\."userId"`));
				expect(statement).toContain(`ORDER BY "candidate_id" ${order} LIMIT 1)) AS "noteId" FROM "user_list_membership"`);
				expect(statement).toMatch(new RegExp(`"membership"\\."userListId" = \\$\\d+ ORDER BY "noteId" ${order} LIMIT 1$`));
				expect(statement).not.toContain('JOIN');
				continue;
			}
			expect(statement).toContain('"note"."visibility"');
			expect(statement).toContain('"membership"."withReplies" = true');
			expect(statement).toContain('JOIN "user"');
			if ('withFiles' in params) {
				expect(statement).toContain('"note"."fileIds" != \'{}\'');
			}
			if (shape === 'members') {
				expect(statement).toContain('"note"."id" = ANY(ARRAY(SELECT unnest(ARRAY(');
				expect(statement).toContain('"note"."userId" = "membership"."userId"');
				expect(statement).toMatch(new RegExp(`"note"\\."visibility".*LIMIT ${limit}\\)\\) AS "noteId" FROM "user_list_membership"`));
				expect(statement).toContain(`ORDER BY "note_id" ${order} LIMIT ${limit}`);
				expect(statement).toContain(`ORDER BY "noteId" ${order} LIMIT ${limit}`);
				expect(statement).toMatch(new RegExp(`ORDER BY "note"\\."id" ${order}$`));
			} else {
				expect(statement).toContain('JOIN "user_list_membership" "membership"');
				expect(statement).toMatch(new RegExp(`ORDER BY "note"\\."id" ${order} LIMIT ${limit}$`));
				if (shape === 'candidates') {
					const [candidateCte] = statement.split(') SELECT ', 1);
					expect(candidateCte).toContain('WITH "candidates" AS (SELECT unnest(ARRAY(SELECT "candidate"."id"');
					expect(candidateCte).toContain('"candidate"."userId" = "membership"."userId"');
					expect(candidateCte).toContain(`ORDER BY "candidate_id" ${order} LIMIT ${limit * 2})) AS "noteId" FROM "user_list_membership"`);
					expect(candidateCte).toContain(`ORDER BY "noteId" ${order} LIMIT ${limit * 2}`);
					expect(candidateCte).not.toContain('JOIN');
					expect(statement).toContain('"note"."id" = ANY(ARRAY(SELECT "noteId" FROM candidates))');
				} else {
					expect(statement).not.toContain('unnest(');
				}
			}
		}
	});
});
