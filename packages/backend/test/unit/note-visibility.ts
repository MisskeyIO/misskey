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
		{} as never,
	);
	service.onModuleInit();
	return { service, followings, followingsQuery, notes, users, userFollowingsCache };
}

describe('NoteEntityService visibility', () => {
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
