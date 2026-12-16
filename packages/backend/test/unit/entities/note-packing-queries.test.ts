/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Test } from '@nestjs/testing';
import { In } from 'typeorm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { GlobalModule } from '@/GlobalModule.js';
import { CacheService } from '@/core/CacheService.js';
import { CoreModule } from '@/core/CoreModule.js';
import { RoleService } from '@/core/RoleService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { DI } from '@/di-symbols.js';
import { MiChannel } from '@/models/Channel.js';
import { MiNote } from '@/models/Note.js';
import { MiRole } from '@/models/Role.js';
import { MiRoleAssignment } from '@/models/RoleAssignment.js';
import { MiUser } from '@/models/User.js';
import type { RoleAssignmentsRepository } from '@/models/_.js';
import type { TestingModule } from '@nestjs/testing';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';

describe('timeline note packing', () => {
	let app: TestingModule;
	let db: DataSource;
	let roles: RoleService;
	let users: UserEntityService;
	let packer: NoteEntityService;
	let cache: CacheService;
	const viewer = { id: 'viewer' };
	const moderator = { id: 'moderator' };
	const channels = ['channel-a', 'channel-b'];
	const authors = Array.from({ length: 20 }, (_, i) => `author-${i}`);

	beforeAll(async () => {
		app = await Test.createTestingModule({ imports: [GlobalModule, CoreModule] }).compile();
		await app.init();
		db = app.get(DI.db);
		packer = app.get(NoteEntityService);
		cache = app.get(CacheService);
		roles = app.get(RoleService);
		users = app.get(UserEntityService);

		await db.getRepository(MiUser).insert([viewer.id, moderator.id, 'suspended', 'member', ...authors].map(id => ({
			id, username: id, usernameLower: id, isSuspended: id === 'suspended',
		})));
		await db.getRepository(MiChannel).insert(channels.map((id, i) => ({
			id, name: id, userId: viewer.id, isSensitive: i === 0, allowRenoteToExternal: i === 1,
		})));
		const now = new Date();
		await db.getRepository(MiRole).insert(['public', 'private', 'expired', 'mod'].map((id, i) => ({
			id, name: id, updatedAt: now, lastUsedAt: now, description: '', displayOrder: i,
			isPublic: id !== 'private', asBadge: id !== 'mod', isModerator: id === 'mod',
		})));
		await db.getRepository(MiRoleAssignment).insert([
			{ id: 'a', userId: 'member', roleId: 'public' },
			{ id: 'b', userId: 'member', roleId: 'private' },
			{ id: 'c', userId: 'member', roleId: 'expired', expiresAt: new Date(0) },
			{ id: 'd', userId: moderator.id, roleId: 'mod' },
			{ id: 'e', userId: viewer.id, roleId: 'mod', expiresAt: new Date(0) },
		]);
	});

	afterAll(async () => {
		await cache.userLanguageCache.delete(viewer.id);
		await app.close();
	});

	test('reads two channels, the viewer language and uncached authors in batches', async () => {
		const notes = db.getRepository(MiNote);
		await notes.insert(authors.map((userId, i) => ({
			id: String(i).padStart(16, '0'), userId, text: `note-${i}`,
			channelId: channels[i % 2], visibility: 'public' as const,
		})));
		const input = await notes.find({ relations: { user: true }, order: { id: 'DESC' } });
		await cache.userLanguageCache.delete(viewer.id);
		const sql = vi.spyOn(db.logger, 'logQuery');
		const redis = vi.spyOn(app.get<Redis>(DI.redis), 'sendCommand');
		const check = vi.spyOn(roles, 'isModerator');
		const result = await packer.packMany(input, viewer);

		expect(result.map(note => note.id)).toEqual(input.map(note => note.id));
		for (const [i, packed] of result.entries()) {
			const channelId = input[i].channelId;
			expect(packed.channel).toEqual({
				id: channelId, name: channelId, color: '#86b300', userId: viewer.id,
				isSensitive: channelId === channels[0], allowRenoteToExternal: channelId === channels[1],
			});
		}
		const count = (table: string) => sql.mock.calls.filter(([query]) => query.includes(`FROM "${table}"`)).length;
		const languageCommands = () => redis.mock.calls
			.filter(([command]) => command.args.some(key => String(key).includes('kvcache:userLang:')))
			.map(([command]) => command.name);
		expect(count('user_lang')).toBe(1);
		expect(languageCommands()).toEqual(['get', 'set']);
		expect(count('channel')).toBe(1);
		expect(count('role_assignment')).toBeLessThanOrEqual(2);
		expect(check).toHaveBeenCalledExactlyOnceWith(viewer);

		sql.mockClear();
		redis.mockClear();
		expect(await packer.packMany(input, viewer)).toEqual(result);
		expect(count('role_assignment')).toBe(0);
		expect(count('user_lang')).toBe(0);
		expect(count('channel')).toBe(1);
		expect(languageCommands()).toEqual([]);
	});

	test('keeps the viewer check local to one batch and skips suspended users before prefetching', async () => {
		const input = ['member', 'suspended', 'member'];
		const prefetch = vi.spyOn(roles, 'prefetchBadgeRoles');
		const ordinary = await users.packMany(input, viewer);
		expect(prefetch.mock.calls[0][0]).not.toContain('suspended');
		expect(ordinary.map(user => user.id)).toEqual(['member', 'member']);
		expect(ordinary[0].badgeRoles?.map(role => role.name)).toEqual(['public']);

		const elevated = await users.packMany(input, moderator);
		expect(elevated.map(user => user.id)).toEqual(input);
		expect(elevated[0].badgeRoles?.map(role => role.name)).toEqual(['private', 'public']);
		expect(await users.packMany(input, null)).toEqual(ordinary);
		expect(await users.packMany(input, viewer)).toEqual(ordinary);
	});

	test('rechecks permissions on a failed preload and fails closed on a persistent error', async () => {
		const input = ['member', 'suspended'];
		const isModerator = vi.spyOn(roles, 'isModerator');
		vi.spyOn(roles, 'prefetchBadgeRoles').mockRejectedValueOnce(new Error('batch unavailable'));
		expect((await users.packMany(input, viewer)).map(user => user.id)).toEqual(['member']);
		expect(isModerator).toHaveBeenCalledTimes(3);
		isModerator.mockRejectedValue(new Error('roles unavailable'));
		expect(await users.packMany(input, viewer)).toEqual([]);
	});

	test('propagates a failed batch query to individual loaders without caching empty assignments', async () => {
		const targets = ['cold-a', 'cold-b'];
		await db.getRepository(MiUser).insert(targets.map(id => ({ id, username: id, usernameLower: id })));
		await db.getRepository(MiRoleAssignment).insert({ id: 'cold', userId: targets[0], roleId: 'public' });
		const find = vi.spyOn(app.get<RoleAssignmentsRepository>(DI.roleAssignmentsRepository), 'findBy').mockRejectedValueOnce(new Error('query failed'));
		const packed = await users.packMany(targets, null);
		expect(find).toHaveBeenNthCalledWith(1, { userId: In(targets) });
		expect(find).toHaveBeenCalledWith({ userId: targets[0] });
		expect(find).toHaveBeenCalledWith({ userId: targets[1] });
		expect(packed.map(user => user.badgeRoles?.map(role => role.name))).toEqual([['public'], []]);
	});
});
