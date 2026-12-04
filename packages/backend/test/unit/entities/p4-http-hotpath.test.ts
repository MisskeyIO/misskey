/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { In } from 'typeorm';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { loadConfig } from '@/config.js';
import { FanoutTimelineEndpointService } from '@/core/FanoutTimelineEndpointService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { RedisKVCache } from '@/misc/cache.js';
import { MiChannel } from '@/models/Channel.js';
import { MiNote } from '@/models/Note.js';
import { MiUser } from '@/models/User.js';
import { miRepository } from '@/models/_.js';
import { createPostgresDataSource } from '@/postgres.js';
import { GetterService } from '@/server/api/GetterService.js';
import type { MiNotification } from '@/models/Notification.js';
import type { MiNoteWithDimension } from '@/models/Note.js';
import type { MiRepository, NotesRepository, UsersRepository } from '@/models/_.js';

const viewer = 'viewer';
const date = new Date('2026-01-01T00:00:00.000Z');

describe('UserEntityService.getRelations', () => {
	test('skips SQL for empty targets and bounds all eight lookups to unique targets', async () => {
		const following = { id: 'following', followerId: viewer, followeeId: 'first', withReplies: true };
		const findBy = vi.fn().mockResolvedValue([following]);
		const paths = [
			['f', 'followeeId', 'followerId', 'second'],
			['f', 'followerId', 'followeeId', 'first'],
			['f', 'followeeId', 'followerId', 'second'],
			['b', 'blockerId', 'blockeeId', 'first'],
			['b', 'blockeeId', 'blockerId', 'second'],
			['m', 'muterId', 'muteeId', 'first'],
			['m', 'muterId', 'muteeId', 'second'],
		];
		const queries = paths.map(([alias, , target, value]) => ({
			select: vi.fn().mockReturnThis(),
			where: vi.fn().mockReturnThis(),
			andWhere: vi.fn().mockReturnThis(),
			getRawMany: vi.fn().mockResolvedValue([{ [`${alias}_${target}`]: value }]),
		}));
		const builders = [
			vi.fn().mockReturnValue(queries[0]),
			vi.fn().mockReturnValueOnce(queries[1]).mockReturnValueOnce(queries[2]),
			vi.fn().mockReturnValueOnce(queries[3]).mockReturnValueOnce(queries[4]),
			vi.fn().mockReturnValue(queries[5]),
			vi.fn().mockReturnValue(queries[6]),
		];
		const service = new UserEntityService(
			{} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
			{ findBy, createQueryBuilder: builders[0] } as never,
			{ createQueryBuilder: builders[1] } as never,
			{ createQueryBuilder: builders[2] } as never,
			{ createQueryBuilder: builders[3] } as never,
			{ createQueryBuilder: builders[4] } as never,
			{} as never, {} as never, {} as never, {} as never,
		);

		await expect(service.getRelations(viewer, [])).resolves.toEqual(new Map());
		expect(findBy).not.toHaveBeenCalled();
		for (const builder of builders) expect(builder).not.toHaveBeenCalled();

		const result = await service.getRelations(viewer, ['first', 'second', 'first']);
		expect([...result.keys()]).toEqual(['first', 'second']);
		expect(result.get('first')).toEqual({
			id: 'first', following, isFollowing: true, isFollowed: false,
			hasPendingFollowRequestFromYou: true, hasPendingFollowRequestToYou: false,
			isBlocking: true, isBlocked: false, isMuted: true, isRenoteMuted: false,
		});
		expect(result.get('second')).toEqual({
			id: 'second', following: null, isFollowing: false, isFollowed: true,
			hasPendingFollowRequestFromYou: false, hasPendingFollowRequestToYou: true,
			isBlocking: false, isBlocked: true, isMuted: false, isRenoteMuted: true,
		});
		const targets = ['first', 'second'];
		expect(findBy).toHaveBeenCalledExactlyOnceWith({ followerId: viewer, followeeId: In(targets) });
		for (const [index, [alias, owner, target]] of paths.entries()) {
			const query = queries[index];
			expect(query.select).toHaveBeenCalledExactlyOnceWith(`${alias}.${target}`);
			expect(query.where).toHaveBeenCalledExactlyOnceWith(`${alias}.${owner} = :me`, { me: viewer });
			expect(query.andWhere).toHaveBeenCalledExactlyOnceWith(`${alias}.${target} IN (:...targets)`, { targets });
			expect(query.getRawMany).toHaveBeenCalledTimes(1);
		}
	});
});

describe('NotificationEntityService follow requests', () => {
	test('keeps pending requests to the viewer in ordinary and grouped results', async () => {
		const users = ['pending', 'other-recipient', 'resolved'].map(id => ({ id }));
		const findRequests = vi.fn().mockResolvedValue([{ followerId: 'pending' }]);
		const services = new Map<string, unknown>([
			['NoteEntityService', { packMany: async () => [] }],
			['UserEntityService', { packMany: async () => users }],
		]);
		const service = new NotificationEntityService(
			{ get: (name: string) => services.get(name) } as never,
			{} as never,
			{ find: async () => users } as never,
			{ find: findRequests } as never,
			{
				userMutingsCache: { fetch: async () => new Set() },
				userProfileCache: { fetch: async () => ({ mutedInstances: [] }) },
			} as never,
		);
		service.onModuleInit();

		const ordinary: MiNotification = {
			id: 'follow', type: 'follow', notifierId: 'resolved', createdAt: date.toISOString(),
		};
		const notifications: MiNotification[] = [
			...['pending', 'other-recipient', 'resolved', 'pending'].map((notifierId, index): MiNotification => ({
				id: String(index), type: 'receiveFollowRequest', notifierId, createdAt: date.toISOString(),
			})),
			ordinary,
		];
		await expect(service.packMany([ordinary], viewer)).resolves.toHaveLength(1);
		expect(findRequests).not.toHaveBeenCalled();

		for (const pack of [service.packMany, service.packGroupedMany]) {
			const packed = await pack(notifications, viewer);
			expect(packed.map(item => item.id)).toEqual(['0', '3', 'follow']);
			expect(findRequests).toHaveBeenLastCalledWith({
				select: { followerId: true },
				where: { followeeId: viewer, followerId: In(users.map(user => user.id)) },
			});
		}
		expect(findRequests).toHaveBeenCalledTimes(2);
	});
});

function dimensionCache() {
	const redis = {
		get: vi.fn().mockResolvedValue(null),
		mget: vi.fn(),
		set: vi.fn().mockResolvedValue('OK'),
	};
	const fetcher = vi.fn();
	const cache = new RedisKVCache<number | null>(redis as never, 'noteDimension', {
		lifetime: 60_000, memoryCacheLifetime: 10_000, fetcher,
		toRedisConverter: JSON.stringify, fromRedisConverter: JSON.parse,
	});
	return { redis, cache, fetcher };
}

describe('RedisKVCache.getMany', () => {
	test('mixes L1 hits, Redis hits and misses and fills L1 for decoded values', async () => {
		const { redis, cache, fetcher } = dimensionCache();
		await cache.set('warm', 0);
		redis.mget.mockResolvedValue(['2', null, 'null']);

		await expect(cache.getMany([])).resolves.toEqual(new Map());
		await expect(cache.getMany(['warm'])).resolves.toEqual(new Map([['warm', 0]]));
		await expect(cache.getMany(['warm', 'cold', 'missing', 'null', 'cold'])).resolves.toEqual(new Map([
			['warm', 0], ['cold', 2], ['missing', undefined], ['null', null],
		]));
		expect(redis.mget).toHaveBeenCalledExactlyOnceWith([
			'kvcache:noteDimension:cold', 'kvcache:noteDimension:missing', 'kvcache:noteDimension:null',
		]);
		await expect(cache.get('cold')).resolves.toBe(2);
		await expect(cache.get('null')).resolves.toBeNull();
		expect(redis.get).not.toHaveBeenCalled();
		expect(fetcher).not.toHaveBeenCalled();
		await expect(cache.get('missing')).resolves.toBeUndefined();
		expect(redis.get).toHaveBeenCalledExactlyOnceWith('kvcache:noteDimension:missing');
	});
});

function createNotePacker(cache: RedisKVCache<number | null>, notesRepository = {}) {
	const user = { id: 'author' };
	const services = new Map<string, unknown>([
		['CacheService', { noteDimensionCache: cache }],
		['UserEntityService', { packMany: async () => [user] }],
		['DriveFileEntityService', {}],
		['CustomEmojiService', { prefetchEmojis: async () => {}, populateEmojis: async () => ({}) }],
		['ReactionService', { convertLegacyReactions: (reactions: Record<string, number>) => reactions }],
		['ReactionsBufferingService', { mergeReactions: (reactions: Record<string, number>) => reactions }],
		['IdService', { parse: () => ({ date }) }],
	]);
	const service = new NoteEntityService(
		{ get: (name: string) => services.get(name) } as never,
		{ dimensions: 3 } as never,
		{} as never, notesRepository as never, {} as never, {} as never, {} as never, {} as never, {} as never,
	);
	service.onModuleInit();
	return service;
}

function note(id: string, fields: Partial<MiNoteWithDimension> = {}): MiNoteWithDimension {
	return {
		id, userId: 'author', userHost: null, text: 'note', visibility: 'public',
		fileIds: [], reactions: {}, reactionAndUserPairCache: [], tags: [], mentions: [], emojis: [],
		...fields,
	} as MiNoteWithDimension;
}

describe('NoteEntityService batch dimensions', () => {
	test('uses one MGET and reuses hits and misses through preview and packing', async () => {
		const { redis, cache } = dimensionCache();
		const packer = createNotePacker(cache);
		const renote = note('renote');
		const reply = note('reply');
		const notes = [
			note('quote', { reply, replyId: reply.id, renote, renoteId: renote.id }),
			note('hidden'),
			note('embedded', { dimension: 2 }),
			...Array.from({ length: 17 }, (_, index) => note(String(index))),
		];
		const dimensions = new Map([['quote', '1'], ['renote', '2']]);
		redis.mget.mockImplementation(async (keys: string[]) => keys.map(key => dimensions.get(key.split(':').at(-1)!) ?? null));

		const packed = await packer.packMany(notes, null, { viewerDimension: 2, skipHide: true });
		expect(packed.map(item => item.id)).toEqual(['quote', 'embedded']);
		expect(packed[0]).toMatchObject({ dimension: 1, renote: { dimension: 2 }, reply: { id: reply.id } });
		expect(packed[0].reply?.dimension).toBeUndefined();
		expect(packed[1].dimension).toBe(2);
		expect(redis.mget).toHaveBeenCalledTimes(1);
		expect([...redis.mget.mock.calls[0][0]].sort()).toEqual([
			...notes.filter(item => item.dimension === undefined).map(item => item.id),
			renote.id, reply.id,
		].map(id => `kvcache:noteDimension:${id}`).sort());
		expect(redis.get).not.toHaveBeenCalled();
	});

	test('batches a default 20-note response, including a renote loaded during packing', async () => {
		const { redis, cache } = dimensionCache();
		const renote = note('renote');
		const findOneOrFail = vi.fn().mockResolvedValue(renote);
		const packer = createNotePacker(cache, { findOneOrFail });
		const notes = [
			note('quote', { renoteId: renote.id }),
			...Array.from({ length: 19 }, (_, index) => note(String(index))),
		];
		redis.mget.mockImplementation(async (keys: string[]) => keys.map(key => key.endsWith(':renote') ? '2' : null));

		const packed = await packer.packMany(notes, null, { skipHide: true });
		expect(packed.map(item => item.id)).toEqual(notes.map(item => item.id));
		expect(packed[0].renote?.dimension).toBe(2);
		expect(findOneOrFail).toHaveBeenCalledTimes(1);
		expect(redis.mget).toHaveBeenCalledTimes(1);
		expect(redis.mget.mock.calls[0][0]).toHaveLength(21);
		expect(redis.get).not.toHaveBeenCalled();
	});

	test('keeps per-note packing on a failed batch read', async () => {
		const { redis, cache } = dimensionCache();
		const packer = createNotePacker(cache);
		redis.mget.mockRejectedValue(new Error('batch read failed'));
		redis.get.mockResolvedValueOnce('2').mockRejectedValueOnce(new Error('individual read failed'));

		const packed = await packer.packMany([note('available'), note('unavailable')], null, { skipHide: true });
		expect(packed.map(item => [item.id, item.dimension])).toEqual([['available', 2]]);
	});
});

describe('PostgreSQL note hydration', () => {
	let db: ReturnType<typeof createPostgresDataSource>;
	let notesRepository: NotesRepository;
	let usersRepository: UsersRepository;
	const root = 'root';
	const reply = 'reply';
	const quote = 'quote';
	const renote = 'renote';
	const channel = 'channel';

	beforeAll(async () => {
		db = await createPostgresDataSource(loadConfig()).initialize();
		notesRepository = db.getRepository(MiNote).extend(miRepository as MiRepository<MiNote>);
		usersRepository = db.getRepository(MiUser).extend(miRepository as MiRepository<MiUser>);
		await usersRepository.insert([
			{
				id: 'author', username: 'author', usernameLower: 'author',
				token: 'fixture-token-01', requireSigninToViewContents: true, lastActiveDate: date,
				makeNotesFollowersOnlyBefore: 120, makeNotesHiddenBefore: 180,
			},
			{ id: 'other', username: 'other', usernameLower: 'other' },
			{ id: 'suspended', username: 'suspended', usernameLower: 'suspended', isSuspended: true },
		]);
		await db.getRepository(MiChannel).insert({
			id: channel, name: 'Fixture', description: 'full channel', userId: 'author',
			isSensitive: true, allowRenoteToExternal: false,
		});
		await notesRepository.insert([
			{ id: reply, userId: 'author', visibility: 'followers' },
			{ id: renote, userId: 'other', visibility: 'public', reactions: { '👍': 1 } },
			{
				id: root, userId: 'author', visibility: 'specified', visibleUserIds: [viewer], channelId: channel,
				replyId: reply, replyUserId: 'author', renoteId: renote, renoteUserId: 'other',
			},
			{ id: quote, userId: 'author', visibility: 'public', renoteId: 'deleted' },
			{ id: 'suspended-note', userId: 'suspended', visibility: 'public' },
			{ id: 'suppressed', userId: 'author', visibility: 'public', renoteId: 'suspended-note', renoteUserId: 'suspended' },
		]);
	});

	afterAll(async () => {
		if (db?.isInitialized) await db.destroy();
	});

	test('hydrates notes/show with one SQL statement and keeps visibility inputs, joined nulls and the missing-note error', async () => {
		const service = new GetterService(usersRepository, notesRepository, {} as never);
		const original = await notesRepository.findOne({
			where: { id: root },
			relations: { user: true, reply: { user: true }, renote: { user: true } },
		});
		const logQuery = vi.spyOn(db.logger, 'logQuery');

		const result = await service.getNoteWithRelations(root);
		expect(logQuery).toHaveBeenCalledTimes(1);
		expect(result).toEqual(original);
		expect(result).toMatchObject({
			visibility: 'specified', visibleUserIds: [viewer], user: { requireSigninToViewContents: true },
			reply: { visibility: 'followers', user: { id: 'author' } },
			renote: { id: renote, user: { id: 'other' } },
		});
		await expect(service.getNoteWithRelations(quote)).resolves.toMatchObject({ renoteId: 'deleted', renote: null, reply: null });
		await expect(service.getNoteWithRelations('deleted')).rejects.toMatchObject({
			id: '9725d0ce-ba28-4dde-95a7-2cbb2c15de24', message: 'No such note.',
		});
	});

	test('projects all three UserLite authors and the channel for HTTP while preserving raw hydration', async () => {
		const packMany = vi.fn().mockResolvedValue([]);
		const service = new FanoutTimelineEndpointService(
			notesRepository,
			{ blockedHosts: [] } as never,
			{ packMany } as never,
			{} as never,
			{ getMulti: async () => [[quote, root, 'suppressed']] } as never,
			{ isItemListedIn: () => false } as never,
			{} as never,
		);
		const options = {
			untilId: null, sinceId: null, limit: 2, allowPartial: false,
			redisTimelines: [], useDbFallback: false, dbFallback: async () => [],
			excludePureRenotes: false,
		};
		const logQuery = vi.spyOn(db.logger, 'logQuery');
		await service.timeline(options);
		expect(packMany.mock.calls[0][0].map((item: MiNote) => item.id)).toEqual([root, quote]);

		await service.timeline({ ...options, noteFilter: item => item.channel?.isSensitive === true });
		const [packedRoot] = packMany.mock.calls[1][0];
		expect(packedRoot).toMatchObject({
			id: root, visibleUserIds: [viewer],
			user: { requireSigninToViewContents: true, lastActiveDate: date, makeNotesFollowersOnlyBefore: 120, makeNotesHiddenBefore: 180 },
			reply: { visibility: 'followers', user: { id: 'author' } },
			renote: { reactions: { '👍': 1 }, user: { id: 'other', isSuspended: false } },
			channel: { id: channel, name: 'Fixture', color: '#86b300', userId: 'author', isSensitive: true, allowRenoteToExternal: false },
		});
		const selected = logQuery.mock.calls[1][0].split(' FROM ')[0];
		for (const alias of ['user', 'replyUser', 'renoteUser']) {
			for (const column of [
				'id', 'name', 'username', 'host', 'avatarId', 'avatarUrl', 'avatarBlurhash', 'avatarDecorations',
				'isBot', 'isCat', 'requireSigninToViewContents', 'makeNotesFollowersOnlyBefore', 'makeNotesHiddenBefore',
				'emojis', 'hideOnlineStatus', 'lastActiveDate', 'isSuspended',
			]) {
				expect(selected).toContain(`"${alias}"."${column}"`);
			}
			expect(selected).not.toContain(`"${alias}"."token"`);
		}
		expect(selected).not.toContain('"channel"."description"');

		const raw = await service.getMiNotes(options);
		const rawSelected = logQuery.mock.lastCall![0].split(' FROM ')[0];
		expect(selected.split(' AS ')).toHaveLength(163);
		expect(rawSelected.split(' AS ')).toHaveLength(246);
		expect(raw).toEqual([
			expect.objectContaining({ id: root, user: expect.objectContaining({ token: 'fixture-token-01' }), channel: expect.objectContaining({ description: 'full channel' }) }),
			expect.objectContaining({ id: quote, renote: null, reply: null, channel: null }),
		]);
	});
});
