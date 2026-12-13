/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { In } from 'typeorm';
import { describe, expect, test, vi } from 'vitest';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { NoteStreamingHidingService } from '@/server/api/stream/NoteStreamingHidingService.js';
import type { Packed } from '@/misc/json-schema.js';
import type { MiNote } from '@/models/Note.js';

const viewer = { id: 'viewer' };

function packedUser(id: string, options: Partial<Packed<'UserLite'>> = {}): Packed<'UserLite'> {
	return { id, ...options } as Packed<'UserLite'>;
}

function packedNote(options: Partial<Packed<'Note'>> = {}): Packed<'Note'> {
	return {
		id: 'note',
		userId: 'author',
		user: packedUser('author'),
		createdAt: '2025-01-01T00:00:00.000Z',
		visibility: 'followers',
		text: 'note text',
		cw: 'content warning',
		fileIds: ['attachment'],
		files: [{ id: 'attachment' }],
		...options,
	} as Packed<'Note'>;
}

function note(id: string, userId: string, options: Partial<MiNote> = {}): MiNote {
	return {
		id,
		userId,
		userHost: null,
		text: id,
		cw: 'content warning',
		visibility: 'followers',
		fileIds: [],
		emojis: [],
		mentions: [],
		tags: [],
		reactions: {},
		reactionAndUserPairCache: [],
		...options,
	} as MiNote;
}

function setup() {
	const followingsQuery = {
		select: vi.fn().mockReturnThis(),
		where: vi.fn().mockReturnThis(),
		getRawMany: vi.fn().mockResolvedValue([]),
	};
	const followings = {
		existsBy: vi.fn().mockResolvedValue(false),
		createQueryBuilder: vi.fn().mockReturnValue(followingsQuery),
	};
	const notes = { findOneOrFail: vi.fn() };
	const channels = { find: vi.fn(), findOneBy: vi.fn() };
	const users = new Map<string, Packed<'UserLite'>>();
	const userFollowingsCache = { get: vi.fn(), fetch: vi.fn() };
	const packUser = (id: string) => users.get(id) ?? packedUser(id);
	const dependencies = {
		UserEntityService: {
			pack: vi.fn(async (id: string) => packUser(id)),
			packMany: vi.fn(async (ids: string[]) => ids.map(packUser)),
		},
		DriveFileEntityService: {
			packManyByIds: vi.fn().mockResolvedValue([]),
			packManyByIdsMap: vi.fn().mockResolvedValue(new Map()),
		},
		CustomEmojiService: {
			prefetchEmojis: vi.fn(),
			populateEmojis: vi.fn().mockResolvedValue({}),
		},
		ReactionService: { convertLegacyReactions: (reactions: object) => reactions },
		ReactionsBufferingService: { mergeReactions: (reactions: object) => reactions },
		IdService: {
			gen: vi.fn().mockReturnValue('z'),
			parse: vi.fn().mockReturnValue({ date: new Date('2025-01-01T00:00:00.000Z') }),
		},
		CacheService: {
			noteDimensionCache: { get: vi.fn() },
			userLanguageCache: { fetch: vi.fn().mockResolvedValue(null) },
			noteLanguageCache: { fetch: vi.fn().mockResolvedValue(null) },
			userFollowingsCache,
		},
	};
	const moduleRef = { get: (name: keyof typeof dependencies) => dependencies[name] };
	const service = new NoteEntityService(
		moduleRef as never,
		{} as never,
		{} as never,
		notes as never,
		followings as never,
		{} as never,
		{} as never,
		{} as never,
		channels as never,
	);
	service.onModuleInit();
	return { service, followings, followingsQuery, notes, users, channels, ...dependencies.CacheService };
}

describe('NoteEntityService visibility', () => {
	test('shares viewer and author languages only within a batch and preserves each language decision', async () => {
		const { service, userLanguageCache, noteLanguageCache } = setup();
		const config = { viewingLangs: ['ja'], showHashtagsInAllLanguages: true, showMediaInAllLanguages: true };
		userLanguageCache.fetch.mockImplementation(async (id: string) => id === viewer.id ? config : { postingLang: 'ja-JP' });
		noteLanguageCache.fetch.mockImplementation(async (id: string) => id === 'other' ? 'en' : null);
		const local = (id: string, fields: Partial<MiNote> = {}) => note(id, 'author', { visibility: 'public', ...fields });
		const input = [
			local('one'), local('other'), local('two'), local('remote', { userHost: 'remote.example' }),
			local('tag', { tags: ['tag'] }), local('media', { fileIds: ['file-a'] }),
			local('mention', { mentions: [viewer.id] }), local('direct', { visibility: 'specified', visibleUserIds: [viewer.id] }),
		];
		const singles = await Promise.allSettled(input.map(item => service.pack(item, viewer)));
		userLanguageCache.fetch.mockClear();
		noteLanguageCache.fetch.mockClear();
		const result = await service.packMany(input, viewer);
		expect(result).toEqual(singles.flatMap(item => item.status === 'fulfilled' ? [item.value] : []));
		expect(result.map(item => item.id)).toEqual(['one', 'two', 'tag', 'media', 'mention', 'direct']);
		expect(userLanguageCache.fetch.mock.calls).toEqual([[viewer.id], ['author']]);
		expect(noteLanguageCache.fetch.mock.calls).toEqual([['one'], ['other'], ['two']]);

		userLanguageCache.fetch.mockResolvedValue({ viewingLangs: ['en'] });
		expect((await service.packMany(input.slice(0, 3), viewer)).map(item => item.id)).toEqual(['other']);
		userLanguageCache.fetch.mockClear();
		await service.packMany(input.slice(-2), viewer);
		await service.packMany(input, null);
		const reply = local('reply');
		const [parent] = await service.packMany([local('parent', { mentions: [viewer.id], replyId: reply.id, reply })], viewer);
		expect(parent.reply?.id).toBe(reply.id);
		expect(userLanguageCache.fetch).not.toHaveBeenCalled();
	});

	test('a rejected language read still allows independent checks and explicit mentions', async () => {
		const { service, userLanguageCache } = setup();
		userLanguageCache.fetch.mockRejectedValueOnce(new Error('read failed'));
		const input = [note('failed', 'author'), note('available', 'author'), note('mention', 'author', { mentions: [viewer.id] })];
		const packed = await service.packMany(input, viewer);
		expect(packed.map(item => item.id)).toEqual(['available', 'mention']);
		expect(userLanguageCache.fetch).toHaveBeenCalledTimes(2);
		userLanguageCache.fetch.mockRejectedValue(new Error('unavailable'));
		expect((await service.packMany(input, viewer)).map(item => item.id)).toEqual(['mention']);
	});

	test('loads missing channel IDs once for roots, replies and renotes, preserving joined and deleted channels', async () => {
		const { service, channels } = setup();
		const channel = { id: 'channel-a', name: 'Channel A' };
		const reply = note('reply', 'author', { channelId: channel.id });
		const renote = note('renote', 'author', { channelId: 'gone' });
		const root = note('root', 'author', { channelId: channel.id, reply, replyId: reply.id, renote, renoteId: renote.id });
		const joined = note('joined', 'author', { channelId: channel.id, channel: { ...channel, name: 'Joined' } as MiNote['channel'] });
		channels.find.mockResolvedValue([channel]);
		const packed = await service.packMany([root, joined, root], null);
		expect(channels.find).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where: { id: In([channel.id, 'gone']) } }));
		expect(channels.findOneBy).not.toHaveBeenCalled();
		expect(packed.map(item => item.channel?.name)).toEqual(['Channel A', 'Joined', 'Channel A']);
		expect(packed[0].reply?.channel?.name).toBe('Channel A');
		expect(packed[0].renote?.channel).toBeUndefined();
		expect(packed[0].renote?.channelId).toBe('gone');
		channels.find.mockClear();
		await service.packMany([joined, note('plain', 'author', { replyId: reply.id, reply })], null, { detail: false });
		expect(channels.find).not.toHaveBeenCalled();
	});

	test('retries a failed channel query individually and drops only the failed note', async () => {
		const { service, channels } = setup();
		channels.find.mockRejectedValue(new Error('batch unavailable'));
		channels.findOneBy.mockResolvedValueOnce({ id: 'channel-a' }).mockRejectedValueOnce(new Error('channel unavailable'));
		const packed = await service.packMany([
			note('first', 'author', { channelId: 'channel-a' }),
			note('second', 'author', { channelId: 'channel-b' }),
			note('third', 'author'),
		], null);
		expect(packed.map(item => item.id)).toEqual(['first', 'third']);
		expect(packed[0].channel?.id).toBe('channel-a');
		expect(channels.findOneBy).toHaveBeenCalledTimes(2);
	});

	test.each([
		{ rule: 'public', note: packedNote({ visibility: 'public' }), me: null, hidden: false },
		{ rule: 'home', note: packedNote({ visibility: 'home' }), me: null, hidden: false },
		{ rule: 'own followers-only note', note: packedNote({ userId: viewer.id }), me: viewer.id, hidden: false },
		{ rule: 'followers-only reply to viewer', note: packedNote({ reply: packedNote({ userId: viewer.id }) }), me: viewer.id, hidden: false },
		{ rule: 'followers-only mention of viewer', note: packedNote({ mentions: [viewer.id] }), me: viewer.id, hidden: false },
		{ rule: 'anonymous viewer of followers-only note', note: packedNote(), me: null, hidden: true },
		{ rule: 'own specified note', note: packedNote({ visibility: 'specified', userId: viewer.id, visibleUserIds: [] }), me: viewer.id, hidden: false },
		{ rule: 'specified recipient', note: packedNote({ visibility: 'specified', visibleUserIds: [viewer.id] }), me: viewer.id, hidden: false },
		{ rule: 'unspecified recipient', note: packedNote({ visibility: 'specified', visibleUserIds: ['other'], mentions: [viewer.id] }), me: viewer.id, hidden: true },
		{ rule: 'anonymous viewer of specified note', note: packedNote({ visibility: 'specified', visibleUserIds: [viewer.id] }), me: null, hidden: true },
		{ rule: 'author requires sign-in', note: packedNote({ visibility: 'public', user: packedUser('author', { requireSigninToViewContents: true }) }), me: null, hidden: true },
		{ rule: 'author hides old notes even when viewer is mentioned', note: packedNote({ mentions: [viewer.id], user: packedUser('author', { makeNotesHiddenBefore: 1_800_000_000 }) }), me: viewer.id, hidden: true },
	])('$rule', async ({ note, me, hidden }) => {
		const { service, followings, userFollowingsCache } = setup();
		await expect(service.shouldHideNote(note, me)).resolves.toBe(hidden);
		await expect(service.shouldHideNotes([note], me)).resolves.toEqual([hidden]);
		expect(followings.existsBy).not.toHaveBeenCalled();
		expect(followings.createQueryBuilder).not.toHaveBeenCalled();
		expect(userFollowingsCache.fetch).not.toHaveBeenCalled();
	});

	test('pack checks the current relationship after unfollowing', async () => {
		const { service, followings, userFollowingsCache } = setup();
		followings.existsBy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		userFollowingsCache.fetch.mockResolvedValue({ author: { withReplies: true } });
		const input = note('note', 'author');

		await expect(service.pack(input, viewer)).resolves.toMatchObject({ text: 'note' });
		await expect(service.pack(input, viewer)).resolves.toMatchObject({
			isHidden: true, text: null, cw: null, fileIds: [], files: [],
		});
		expect(followings.existsBy).toHaveBeenCalledTimes(2);
		expect(followings.existsBy).toHaveBeenCalledWith({ followerId: viewer.id, followeeId: 'author' });
		expect(followings.createQueryBuilder).not.toHaveBeenCalled();
		expect(userFollowingsCache.get).not.toHaveBeenCalled();
		expect(userFollowingsCache.fetch).not.toHaveBeenCalled();
	});

	test('packMany batches distinct authors, including notes resolved while packing', async () => {
		const { service, followings, followingsQuery, notes, users, userFollowingsCache } = setup();
		users.set('old-home', packedUser('old-home', { makeNotesFollowersOnlyBefore: 1_800_000_000 }));
		notes.findOneOrFail.mockResolvedValue(note('quoted-note', 'quoted-author'));
		followingsQuery.getRawMany.mockResolvedValue([{ followeeId: 'followed' }]);
		const result = await service.packMany([
			note('followed-1', 'followed'),
			note('followed-2', 'followed'),
			note('unfollowed', 'unfollowed'),
			note('mentioned', 'mentioned-author', { mentions: [viewer.id] }),
			note('old-home', 'old-home', { visibility: 'home' }),
			note('quote', 'quoter', { visibility: 'public', renoteId: 'quoted-note' }),
			note('reply', 'reply-author', {
				replyId: 'viewer-note',
				reply: note('viewer-note', viewer.id),
			}),
			note('public-reply', 'public-reply-author', {
				visibility: 'public',
				replyId: 'third-party-note',
				reply: note('third-party-note', 'third-party-author'),
			}),
		], viewer);

		expect(result.map(packed => packed.text)).toEqual(['followed-1', 'followed-2', null, 'mentioned', null, 'quote', 'reply', 'public-reply']);
		expect(result[4]).toMatchObject({ visibility: 'followers', isHidden: true });
		expect(result[5].renote).toMatchObject({ isHidden: true, text: null });
		expect(result[7].reply).toMatchObject({ userId: 'third-party-author', isHidden: true, text: null });
		expect(followingsQuery.select).toHaveBeenCalledExactlyOnceWith('following.followeeId', 'followeeId');
		expect(followingsQuery.where).toHaveBeenCalledExactlyOnceWith({
			followerId: viewer.id, followeeId: In(['followed', 'unfollowed', 'old-home', 'quoted-author', 'third-party-author']),
		});
		expect(followingsQuery.getRawMany).toHaveBeenCalledTimes(1);
		expect(followings.existsBy).not.toHaveBeenCalled();
		expect(userFollowingsCache.fetch).not.toHaveBeenCalled();
	});

	test('packMany skips relationship queries for anonymous and skipHide packing', async () => {
		const { service, followings, userFollowingsCache } = setup();
		const input = [note('note', 'author')];

		await expect(service.packMany(input, null)).resolves.toMatchObject([{ isHidden: true, text: null }]);
		await expect(service.packMany(input, viewer, { skipHide: true })).resolves.toMatchObject([{ text: 'note' }]);
		expect(followings.createQueryBuilder).not.toHaveBeenCalled();
		expect(followings.existsBy).not.toHaveBeenCalled();
		expect(userFollowingsCache.fetch).not.toHaveBeenCalled();
	});

	test('pack and packMany fail closed when the relationship lookup fails', async () => {
		const { service, followings, followingsQuery } = setup();
		followings.existsBy.mockRejectedValue(new Error('followings unavailable'));
		followingsQuery.getRawMany.mockRejectedValue(new Error('followings unavailable'));

		const input = note('note', 'author');
		await expect(service.pack(input, viewer)).rejects.toThrow('followings unavailable');
		await expect(service.packMany([input], viewer)).rejects.toThrow('followings unavailable');
	});
});

describe('NoteStreamingHidingService visibility', () => {
	test('uses the connection followings for notes and renotes without a lookup', async () => {
		const { service, followings, userFollowingsCache } = setup();
		const streaming = new NoteStreamingHidingService(service);
		const restricted = packedNote();
		const renote = packedNote({
			visibility: 'public', renoteId: restricted.id, renote: restricted, text: null, cw: null, fileIds: [],
		});
		const knownFollowings = { author: { withReplies: false } };

		await expect(streaming.filter(restricted, viewer.id, knownFollowings)).resolves.toBe(restricted);
		await expect(streaming.filter(renote, viewer.id, knownFollowings)).resolves.toBe(renote);
		await expect(streaming.filter(restricted, viewer.id, {})).resolves.toMatchObject({ isHidden: true, text: null });
		await expect(streaming.filter(renote, viewer.id, {})).resolves.toBeNull();
		await expect(streaming.filter({ ...renote, text: 'quote' }, viewer.id, {})).resolves.toMatchObject({
			text: 'quote',
			renote: { isHidden: true, text: null },
		});
		expect(restricted.text).toBe('note text');
		expect(followings.existsBy).not.toHaveBeenCalled();
		expect(followings.createQueryBuilder).not.toHaveBeenCalled();
		expect(userFollowingsCache.fetch).not.toHaveBeenCalled();
	});

	test('redacts a quoted note on a clone and skips a pure renote', async () => {
		const { service, followings, followingsQuery, userFollowingsCache } = setup();
		const streaming = new NoteStreamingHidingService(service);
		const restricted = packedNote({
			userId: 'restricted',
			poll: { multiple: false, expiresAt: null, choices: [] },
		});
		const quote = packedNote({ visibility: 'public', renoteId: restricted.id, renote: restricted });

		const filtered = await streaming.filter(quote, viewer.id);
		expect(filtered).not.toBe(quote);
		expect(filtered).toMatchObject({
			text: 'note text',
			renote: { isHidden: true, text: null, cw: null, fileIds: [], files: [] },
		});
		expect(filtered?.renote?.poll).toBeUndefined();
		expect(restricted.text).toBe('note text');
		expect(restricted.poll).toBeDefined();
		expect(followingsQuery.where).toHaveBeenCalledExactlyOnceWith({
			followerId: viewer.id, followeeId: In(['restricted']),
		});
		expect(followingsQuery.getRawMany).toHaveBeenCalledTimes(1);
		await expect(streaming.filter({ ...quote, text: null, cw: null, fileIds: [] }, viewer.id)).resolves.toBeNull();
		expect(followings.existsBy).not.toHaveBeenCalled();
		expect(userFollowingsCache.fetch).not.toHaveBeenCalled();
	});
});
