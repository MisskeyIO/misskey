/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { In } from 'typeorm';
import { describe, expect, test, vi } from 'vitest';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import type { MiNote } from '@/models/Note.js';
import type { MiGroupedNotification, MiNotification } from '@/models/Notification.js';
import type { MiUser } from '@/models/User.js';

const me = { id: 'viewer' };
const createdAt = '2026-01-01T00:00:00.000Z';

describe('UserEntityService.packMany', () => {
	function setup() {
		const findUsers = vi.fn().mockResolvedValue([{ id: 'second' }, { id: 'first' }]);
		const findProfiles = vi.fn().mockResolvedValue([{ userId: 'second' }, { userId: 'first' }]);
		const findMemos = vi.fn().mockResolvedValue([{ targetUserId: 'first', memo: 'memo' }]);
		const pins = {
			where: vi.fn().mockReturnThis(),
			innerJoinAndSelect: vi.fn().mockReturnThis(),
			getMany: vi.fn().mockResolvedValue([{ userId: 'first', id: 'pin' }]),
		};
		const createQueryBuilder = vi.fn().mockReturnValue(pins);
		const roles = { isModerator: vi.fn().mockResolvedValue(false), prefetchBadgeRoles: vi.fn().mockResolvedValue(undefined) };
		const meta = { showRoleBadgesOfRemoteUsers: false };
		const service = new UserEntityService(
			{ get: (name: string) => name === 'RoleService' ? roles : undefined } as never, {} as never, meta as never, {} as never,
			{ findBy: findUsers } as never,
			{} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
			{ createQueryBuilder } as never, { findBy: findProfiles } as never,
			{} as never, { findBy: findMemos } as never,
		);
		service.onModuleInit();
		const relations = new Map([['first', { isFollowing: true }]]);
		const getRelations = vi.spyOn(service, 'getRelations').mockResolvedValue(relations as never);
		const pack = vi.spyOn(service, 'pack').mockImplementation(async user => {
			if (typeof user === 'string' || user.id === 'rejected') throw new Error('Cannot pack user');
			return { id: user.id } as never;
		});
		return { service, findUsers, findProfiles, findMemos, pins, createQueryBuilder, relations, getRelations, pack, roles, meta };
	}

	test('skips remote badges when disabled and only checks the viewer for nonempty batches', async () => {
		const { service, roles, meta } = setup();
		const users = [{ id: 'remote', host: 'remote.example' } as MiUser, { id: 'local', host: null } as MiUser];
		await service.packMany([], me);
		expect(roles.isModerator).not.toHaveBeenCalled();
		await service.packMany(users, me);
		expect(roles.isModerator).toHaveBeenCalledExactlyOnceWith(me);
		expect(roles.prefetchBadgeRoles).toHaveBeenCalledExactlyOnceWith(['local']);
		meta.showRoleBadgesOfRemoteUsers = true;
		await service.packMany(users, null);
		expect(roles.prefetchBadgeRoles).toHaveBeenLastCalledWith(['remote', 'local']);
		expect(roles.isModerator).toHaveBeenCalledTimes(1);
	});

	test('defaults to UserLite, deduplicates ID lookups, and keeps input order and duplicates', async () => {
		const { service, findUsers, findProfiles, findMemos, createQueryBuilder, getRelations, pack } = setup();
		const hydrated = { id: 'hydrated' } as MiUser;
		const rejected = { id: 'rejected' } as MiUser;

		await expect(service.packMany(['first', hydrated, 'second', 'first', 'missing', rejected], me))
			.resolves.toEqual([{ id: 'first' }, hydrated, { id: 'second' }, { id: 'first' }]);
		expect(findUsers).toHaveBeenCalledExactlyOnceWith({ id: In(['first', 'second', 'missing']) });
		expect(findProfiles).not.toHaveBeenCalled();
		expect(findMemos).not.toHaveBeenCalled();
		expect(getRelations).not.toHaveBeenCalled();
		expect(createQueryBuilder).not.toHaveBeenCalled();
		expect(pack).toHaveBeenNthCalledWith(2, hydrated, me, expect.objectContaining({ schema: 'UserLite' }));
	});

	test('preloads profiles, memos, relations and pins for UserDetailed', async () => {
		const { service, findProfiles, findMemos, pins, createQueryBuilder, getRelations, relations, pack } = setup();

		await expect(service.packMany(['first', 'second', 'first'], me, { schema: 'UserDetailed' }))
			.resolves.toEqual([{ id: 'first' }, { id: 'second' }, { id: 'first' }]);
		expect(findProfiles).toHaveBeenCalledExactlyOnceWith({ userId: In(['first', 'second']) });
		expect(findMemos).toHaveBeenCalledExactlyOnceWith({ userId: me.id });
		expect(getRelations).toHaveBeenCalledExactlyOnceWith(me.id, ['first', 'second']);
		expect(createQueryBuilder).toHaveBeenCalledExactlyOnceWith('pin');
		expect(pins.where).toHaveBeenCalledExactlyOnceWith('pin.userId IN (:...userIds)', { userIds: ['first', 'second'] });
		expect(pins.getMany).toHaveBeenCalledTimes(1);
		expect(pack).toHaveBeenNthCalledWith(1, { id: 'first' }, me, {
			schema: 'UserDetailed',
			userProfile: { userId: 'first' },
			userMemos: new Map([['first', 'memo']]),
			userRelations: relations,
			pinNotes: new Map([['first', [{ userId: 'first', id: 'pin' }]]]),
		});
	});
});

describe('NoteEntityService.packMany', () => {
	function note(id: string, fields: Partial<MiNote> = {}): MiNote {
		return {
			id,
			userId: 'author',
			userHost: 'example.test',
			emojis: [id],
			text: 'note',
			visibility: 'public',
			fileIds: [],
			reactions: {},
			reactionAndUserPairCache: [],
			tags: [],
			mentions: [],
			...fields,
		} as MiNote;
	}

	test('packs shared files and hydrated authors once and preserves note and reaction output', async () => {
		const author = { id: 'author', emojis: ['author'] } as MiUser;
		const deep = note('deep');
		const renote = note('renote', { renoteId: deep.id, fileIds: ['file-b'] });
		const reply = note('reply', { user: author, fileIds: ['file-a'] });
		const first = note('first', {
			fileIds: ['file-b', 'file-a', 'file-b'],
			replyId: reply.id,
			reply,
			replyUserId: author.id,
			renoteId: renote.id,
			renote,
			renoteUserId: author.id,
			reactions: { '👍': 2 },
		});
		const second = note('second', { user: author, fileIds: ['file-a'], reactions: { '👍': 1 } });
		const packFiles = vi.fn(async (ids: string[]) => new Map(ids.map(id => [id, { id }])));
		const packUsers = vi.fn().mockResolvedValue([{ id: author.id }]);
		const packUser = vi.fn();
		const prefetchEmojis = vi.fn().mockResolvedValue(undefined);
		const findReactions = vi.fn().mockResolvedValue([{ noteId: first.id, reaction: '👍' }]);
		const findNote = vi.fn().mockResolvedValue(deep);
		const services = new Map<string, unknown>([
			['DriveFileEntityService', { packManyByIdsMap: packFiles }],
			['UserEntityService', { packMany: packUsers, pack: packUser }],
			['CustomEmojiService', {
				prefetchEmojis,
				parseEmojiStr: (name: string, host: string) => ({ name, host }),
				populateEmojis: (names: string[]) => Object.fromEntries(names.map(name => [name, `https://example.test/${name}`])),
			}],
			['ReactionService', {
				convertLegacyReaction: (reaction: string) => reaction,
				convertLegacyReactions: (reactions: Record<string, number>) => reactions,
				decodeReaction: () => ({ name: null }),
			}],
			['ReactionsBufferingService', { mergeReactions: (reactions: Record<string, number>) => reactions }],
			['IdService', { gen: () => 'z', parse: () => ({ date: new Date(createdAt) }) }],
			['CacheService', { noteDimensionCache: { get: () => undefined } }],
		]);
		const service = new NoteEntityService(
			{ get: (name: string) => services.get(name) } as never,
			{} as never, {} as never, { findOneOrFail: findNote } as never,
			{} as never, {} as never, {} as never, { findBy: findReactions } as never, {} as never,
		);
		service.onModuleInit();
		vi.spyOn(service, 'isLanguageVisibleToMe').mockResolvedValue(true);

		const packed = await service.packMany([first, second, first], me, { skipHide: true });
		expect(packed.map(p => p.id)).toEqual(['first', 'second', 'first']);
		expect(packed[0]).toMatchObject({
			user: { id: author.id },
			files: [{ id: 'file-b' }, { id: 'file-a' }, { id: 'file-b' }],
			myReaction: '👍',
			reply: { id: reply.id, emojis: { reply: 'https://example.test/reply' } },
			renote: { id: renote.id, renote: { id: deep.id, emojis: { deep: 'https://example.test/deep' } } },
		});
		expect(packed[1].myReaction).toBeUndefined();
		expect(packed[2]).toEqual(packed[0]);
		expect(packFiles).toHaveBeenCalledExactlyOnceWith(['file-b', 'file-a'], me);
		expect(packUsers).toHaveBeenCalledExactlyOnceWith([author], me);
		expect(packUser).not.toHaveBeenCalled();
		expect(findReactions).toHaveBeenCalledExactlyOnceWith({ userId: me.id, noteId: In([first.id, second.id]) });

		const [batch, ...perNote] = prefetchEmojis.mock.calls.map(([emojis]) => emojis.map(({ name }: { name: string }) => name));
		expect(batch).toEqual(expect.arrayContaining(['first', 'second', 'reply', 'renote']));
		expect(perNote.flat()).toContain('deep');
		expect(perNote.flat()).not.toContain('first');
		expect(perNote.flat()).not.toContain('second');
		expect(perNote.flat()).not.toContain('reply');
		expect(perNote.flat()).not.toContain('renote');
	});
});

describe('NotificationEntityService.packMany', () => {
	const alice = { id: 'alice' };
	const bob = { id: 'bob' };
	const muted = { id: 'muted' };
	const suspended = { id: 'suspended', isSuspended: true };
	const mutedHost = { id: 'remote', host: 'muted.example' };

	function follow(id: string, notifierId: string): MiNotification {
		return { id, notifierId, createdAt, type: 'follow' };
	}

	function setup() {
		const findUsers = vi.fn().mockResolvedValue([alice, muted, suspended, mutedHost]);
		const packUsers = vi.fn().mockImplementation(async (users: { id: string }[]) => users.map(({ id }) => ({ id })));
		const packUser = vi.fn();
		const note = { id: 'note' };
		const services = new Map<string, unknown>([
			['NoteEntityService', { packMany: vi.fn().mockResolvedValue([note]) }],
			['UserEntityService', { packMany: packUsers, pack: packUser }],
		]);
		const service = new NotificationEntityService(
			{ get: (name: string) => services.get(name) } as never,
			{ find: vi.fn().mockResolvedValue([note]) } as never,
			{ find: findUsers } as never,
			{} as never,
			{
				userMutingsCache: { fetch: vi.fn().mockResolvedValue(new Set([muted.id])) },
				userProfileCache: { fetch: vi.fn().mockResolvedValue({ mutedInstances: [mutedHost.host] }) },
			} as never,
		);
		service.onModuleInit();
		return { service, findUsers, packUsers, packUser, note };
	}

	test('reuses validation rows and keeps valid notifications in caller order', async () => {
		const { service, findUsers, packUsers } = setup();
		const notifications = [
			follow('first', alice.id),
			follow('missing', 'missing'),
			follow('muted', muted.id),
			follow('suspended', suspended.id),
			follow('remote', mutedHost.id),
			follow('last', alice.id),
		];

		await expect(service.packMany(notifications, me.id)).resolves.toEqual(
			['first', 'last'].map(id => ({ id, createdAt, type: 'follow', userId: alice.id, user: alice })),
		);
		expect(findUsers).toHaveBeenCalledExactlyOnceWith({ where: { id: In([alice.id, 'missing', muted.id, suspended.id, mutedHost.id]) } });
		expect(packUsers).toHaveBeenCalledExactlyOnceWith([alice], me);
	});

	test('fetches only missing grouped users and preserves duplicate group members', async () => {
		const { service, findUsers, packUsers, packUser, note } = setup();
		findUsers.mockResolvedValueOnce([alice]).mockResolvedValueOnce([bob]);
		const notifications: MiGroupedNotification[] = [
			follow('first', alice.id),
			follow('deleted', 'deleted'),
			{
				id: 'group', createdAt, type: 'renote:grouped', noteId: note.id,
				userIds: [bob.id, alice.id, 'deleted', bob.id, 'missing'],
			},
		];

		const packed = await service.packGroupedMany(notifications, me.id);
		expect(packed.map(n => n.id)).toEqual(['first', 'group']);
		expect(packed[1]).toMatchObject({ type: 'renote:grouped', note, users: [bob, alice, bob] });
		expect(findUsers).toHaveBeenCalledTimes(2);
		expect(findUsers).toHaveBeenNthCalledWith(1, { where: { id: In([alice.id, 'deleted']) } });
		expect(findUsers).toHaveBeenNthCalledWith(2, { where: { id: In([bob.id, 'missing']) } });
		expect(packUsers).toHaveBeenCalledExactlyOnceWith([alice, bob], me);
		expect(packUser).not.toHaveBeenCalled();
	});
});
