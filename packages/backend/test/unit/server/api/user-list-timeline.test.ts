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
import { MiNote } from '@/models/Note.js';
import { MiUser } from '@/models/User.js';
import { MiUserList } from '@/models/UserList.js';
import { MiUserListMembership } from '@/models/UserListMembership.js';
import UserListTimeline from '@/server/api/endpoints/notes/user-list-timeline.js';
import type { MiLocalUser } from '@/models/User.js';
import type { TestingModule } from '@nestjs/testing';
import type { DataSource } from 'typeorm';

describe('リストの新着取得', () => {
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

		await db.getRepository(MiUser).insert(['viewer', 'member', 'other'].map(id => ({ id, username: id, usernameLower: id })));
		viewer = await db.getRepository(MiUser).findOneByOrFail({ id: 'viewer' }) as MiLocalUser;
		await db.getRepository(MiUserList).insert({ id: listId, userId: viewer.id, name: 'list' });
		await db.getRepository(MiUserListMembership).insert({ id: 'membership', userListId: listId, userListUserId: viewer.id, userId: 'member' });
		await db.getRepository(MiNote).insert([
			{ id: 'n1', userId: 'member', text: 'start', visibility: 'public' },
			{ id: 'n2', userId: 'member', text: 'private', visibility: 'followers' },
			{ id: 'n3', userId: 'member', text: 'visible', visibility: 'public' },
			{ id: 'n4', userId: 'other', text: 'outside', visibility: 'public' },
		]);
	});

	afterAll(async () => {
		await app.close();
	});

	test('リスト外にだけ新着があるときは全投稿を対象にした検索に戻らない', async () => {
		const sql = vi.spyOn(db.logger, 'logQuery');
		expect(await endpoint.exec({ listId, sinceId: 'n3' }, viewer, null)).toEqual([]);
		const reads = sql.mock.calls.filter(([q]) => q.includes('FROM "note"'));
		expect(reads.length).toBeGreaterThan(0);
		for (const [q] of reads) {
			expect(q).toContain('FROM "user_list_membership"');
			expect(q).toContain('LIMIT');
		}
	});

	test('メンバーごとの候補と表示条件を同じSQLで照合する', async () => {
		const sql = vi.spyOn(db.logger, 'logQuery');
		const result = await endpoint.exec({ listId, sinceId: 'n1', limit: 3 }, viewer, null);
		expect(result).toMatchObject([{ id: 'n3' }]);
		const reads = sql.mock.calls.filter(([q]) => q.includes('FROM "note"'));
		expect(reads).toHaveLength(1);
		const [statement] = reads[0];
		expect(statement).toContain('FROM "user_list_membership"');
		expect(statement).toContain('JOIN "user"');
		expect(statement).toContain('"note"."id" = ANY');
	});

	test('直近の更新確認ではメンバー別の先読みをしない', async () => {
		const sql = vi.spyOn(db.logger, 'logQuery');
		await endpoint.exec({ listId, sinceDate: Date.now() - 5000 }, viewer, null);
		const reads = sql.mock.calls.filter(([q]) => q.includes('FROM "note"'));
		expect(reads).toHaveLength(1);
		expect(reads[0][0]).not.toContain('unnest');
	});

	test('上下両端を指定したときは従来の降順クエリを使う', async () => {
		const sql = vi.spyOn(db.logger, 'logQuery');
		const result = await endpoint.exec({ listId, sinceId: 'n0', untilId: 'n4', limit: 2 }, viewer, null);
		expect(result).toMatchObject([{ id: 'n3' }, { id: 'n1' }]);
		const reads = sql.mock.calls.filter(([q]) => q.includes('FROM "note"'));
		expect(reads).toHaveLength(1);
		expect(reads[0][0]).not.toContain('unnest');
	});
});
