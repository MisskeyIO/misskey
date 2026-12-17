/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { EntityNotFoundError, In } from 'typeorm';
import { ModuleRef } from '@nestjs/core';
import { DI } from '@/di-symbols.js';
import type { Packed } from '@/misc/json-schema.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { MiUser } from '@/models/User.js';
import type { MiNote, MiNoteWithDimension } from '@/models/Note.js';
import type { UsersRepository, NotesRepository, FollowingsRepository, PollsRepository, PollVotesRepository, NoteReactionsRepository, ChannelsRepository, MiChannel, MiMeta, MiUserLanguage } from '@/models/_.js';
import { bindThis } from '@/decorators.js';
import { isNotNull } from '@/misc/is-not-null.js';
import { DebounceLoader } from '@/misc/loader.js';
import { IdService } from '@/core/IdService.js';
import { normalizeDimension, shouldDeliverByDimension } from '@/misc/dimension.js';
import { shouldHideNoteByTime } from '@/misc/should-hide-note-by-time.js';
import { ReactionsBufferingService } from '@/core/ReactionsBufferingService.js';
import { CacheService } from '@/core/CacheService.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import type { OnModuleInit } from '@nestjs/common';
import type { CustomEmojiService } from '../CustomEmojiService.js';
import type { ReactionService } from '../ReactionService.js';
import type { UserEntityService } from './UserEntityService.js';
import type { DriveFileEntityService } from './DriveFileEntityService.js';

type LanguageReads = Map<MiUser['id'], Promise<MiUserLanguage | null>>;

// is-renote.tsとよしなにリンク
function isPureRenote(note: MiNote): note is MiNote & { renoteId: MiNote['id']; renote: MiNote } {
	return (
		note.renote != null &&
		note.reply == null &&
		note.text == null &&
		note.cw == null &&
		(note.fileIds == null || note.fileIds.length === 0) &&
		!note.hasPoll
	);
}

function getAppearNoteIds(notes: MiNote[]): Set<string> {
	const appearNoteIds = new Set<string>();
	for (const note of notes) {
		if (isPureRenote(note)) {
			appearNoteIds.add(note.renoteId);
		} else {
			appearNoteIds.add(note.id);
		}
	}
	return appearNoteIds;
}

async function nullIfEntityNotFound<T>(promise: Promise<T>): Promise<T | null> {
	try {
		return await promise;
	} catch (err) {
		if (err instanceof EntityNotFoundError) {
			return null;
		}
		throw err;
	}
}

@Injectable()
export class NoteEntityService implements OnModuleInit {
	private userEntityService: UserEntityService;
	private driveFileEntityService: DriveFileEntityService;
	private customEmojiService: CustomEmojiService;
	private reactionService: ReactionService;
	private reactionsBufferingService: ReactionsBufferingService;
	private idService: IdService;
	private cacheService: CacheService;
	private noteLoader = new DebounceLoader(this.findNoteOrFail);

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.pollsRepository)
		private pollsRepository: PollsRepository,

		@Inject(DI.pollVotesRepository)
		private pollVotesRepository: PollVotesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,
	) {
	}

	onModuleInit() {
		this.userEntityService = this.moduleRef.get('UserEntityService');
		this.driveFileEntityService = this.moduleRef.get('DriveFileEntityService');
		this.customEmojiService = this.moduleRef.get('CustomEmojiService');
		this.reactionService = this.moduleRef.get('ReactionService');
		this.reactionsBufferingService = this.moduleRef.get('ReactionsBufferingService');
		this.idService = this.moduleRef.get('IdService');
		this.cacheService = this.moduleRef.get('CacheService');
	}

	@bindThis
	private treatVisibility(packedNote: Packed<'Note'>): Packed<'Note'>['visibility'] {
		if (packedNote.visibility === 'public' || packedNote.visibility === 'home') {
			const followersOnlyBefore = packedNote.user.makeNotesFollowersOnlyBefore;
			if (shouldHideNoteByTime(followersOnlyBefore, packedNote.createdAt)) {
				packedNote.visibility = 'followers';
			}
		}
		return packedNote.visibility;
	}

	private getUserLanguage(id: MiUser['id'], reads?: LanguageReads) {
		const pending = reads?.get(id);
		if (pending) {
			// A failed first read must not discard the other notes in the batch.
			return pending.catch(() => this.cacheService.userLanguageCache.fetch(id));
		}
		const language = this.cacheService.userLanguageCache.fetch(id);
		reads?.set(id, language);
		return language;
	}

	@bindThis
	public async isLanguageVisibleToMe(note: MiNote | Packed<'Note'>, meId: MiUser['id'] | null | undefined, reads?: LanguageReads): Promise<boolean> {
		if (!meId) return true;
		if (note.mentions?.includes(meId)) return true;
		if (note.visibleUserIds?.includes(meId)) return true;

		const languageConfig = await this.getUserLanguage(meId, reads);
		const viewingLangs = languageConfig?.viewingLangs ?? null;
		if (viewingLangs == null) return true;
		if (viewingLangs.length === 0) return true;

		if (languageConfig?.showMediaInAllLanguages) {
			const fileIds = (note as MiNote).fileIds ?? (note as Packed<'Note'>).fileIds;
			const renoteFileIds = (note as MiNote).renote?.fileIds ?? (note as Packed<'Note'>).renote?.fileIds;
			if ((Array.isArray(fileIds) && fileIds.length > 0) || (Array.isArray(renoteFileIds) && renoteFileIds.length > 0)) return true;
		}

		if (languageConfig?.showHashtagsInAllLanguages) {
			const tags = (note as MiNote).tags ?? (note as Packed<'Note'>).tags;
			const renoteTags = (note as MiNote).renote?.tags ?? (note as Packed<'Note'>).renote?.tags;
			if ((Array.isArray(tags) && tags.length > 0) || (Array.isArray(renoteTags) && renoteTags.length > 0)) return true;
		}

		let noteLang: string | null = null;
		if (((note as MiNote).userHost ?? note.user?.host ?? null) != null) noteLang = 'remote';

		noteLang ??= await this.cacheService.noteLanguageCache.fetch(note.id);
		noteLang ??= (await this.getUserLanguage(note.userId, reads))?.postingLang ?? null;
		noteLang ??= 'unknown';

		return viewingLangs.includes(noteLang) || viewingLangs.some(l => l.startsWith(`${noteLang}-`) || noteLang.startsWith(`${l}-`));
	}

	@bindThis
	public async shouldHideNote(packedNote: Packed<'Note'>, meId: MiUser['id'] | null): Promise<boolean> {
		const decision = this.getHideDecision(packedNote, meId);
		if (decision != null || meId == null) return decision ?? true;

		return !(await this.followingsRepository.existsBy({ followerId: meId, followeeId: packedNote.userId }));
	}

	@bindThis
	public async shouldHideNotes(
		packedNotes: Packed<'Note'>[],
		meId: MiUser['id'] | null,
		knownFollowings?: Readonly<Record<string, unknown>>,
	): Promise<boolean[]> {
		const followeeIds = new Set<MiUser['id']>();
		const decisions = packedNotes.map(note => {
			const decision = this.getHideDecision(note, meId);
			if (decision != null) return decision;
			if (knownFollowings != null) return !Object.hasOwn(knownFollowings, note.userId);
			followeeIds.add(note.userId);
			return undefined;
		});

		if (meId == null || followeeIds.size === 0) return decisions.map(decision => decision ?? true);

		const followings = await this.followingsRepository.createQueryBuilder('following')
			.select('following.followeeId', 'followeeId')
			.where({ followerId: meId, followeeId: In([...followeeIds]) })
			.getRawMany<{ followeeId: MiUser['id'] }>();
		const followed = new Set(followings.map(following => following.followeeId));
		return decisions.map((decision, i) => decision ?? !followed.has(packedNotes[i].userId));
	}

	// undefined means the decision requires a follow relationship from the viewer to the author.
	private getHideDecision(packedNote: Packed<'Note'>, meId: MiUser['id'] | null): boolean | undefined {
		if (meId === packedNote.userId) return false;

		if (packedNote.user.requireSigninToViewContents && meId == null) return true;
		if (shouldHideNoteByTime(packedNote.user.makeNotesHiddenBefore, packedNote.createdAt)) return true;

		if (packedNote.visibility === 'specified') {
			return meId == null || !packedNote.visibleUserIds!.includes(meId);
		}

		if (packedNote.visibility === 'followers') {
			if (meId == null) return true;
			if (packedNote.reply?.userId === meId || packedNote.mentions?.includes(meId)) return false;
			return undefined;
		}

		return false;
	}

	@bindThis
	public hideNote(packedNote: Packed<'Note'>): void {
		packedNote.visibleUserIds = undefined;
		packedNote.fileIds = [];
		packedNote.files = [];
		packedNote.text = null;
		packedNote.poll = undefined;
		packedNote.cw = null;
		packedNote.isHidden = true;
		// TODO: hiddenReason みたいなのを提供しても良さそう
	}

	@bindThis
	private async populatePoll(note: MiNote, meId: MiUser['id'] | null) {
		const poll = await this.pollsRepository.findOneByOrFail({ noteId: note.id });
		const choices = poll.choices.map(c => ({
			text: c,
			votes: poll.votes[poll.choices.indexOf(c)],
			isVoted: false,
		}));

		if (meId) {
			if (poll.multiple) {
				const votes = await this.pollVotesRepository.findBy({
					userId: meId,
					noteId: note.id,
				});

				const myChoices = votes.map(v => v.choice);
				for (const myChoice of myChoices) {
					choices[myChoice].isVoted = true;
				}
			} else {
				const vote = await this.pollVotesRepository.findOneBy({
					userId: meId,
					noteId: note.id,
				});

				if (vote) {
					choices[vote.choice].isVoted = true;
				}
			}
		}

		return {
			multiple: poll.multiple,
			expiresAt: poll.expiresAt?.toISOString() ?? null,
			choices,
		};
	}

	@bindThis
	public async populateMyReaction(note: { id: MiNote['id']; reactions: MiNote['reactions']; reactionAndUserPairCache?: MiNote['reactionAndUserPairCache']; }, meId: MiUser['id'], _hint_?: {
		myReactions: Map<MiNote['id'], string | null>;
	}) {
		if (_hint_?.myReactions) {
			const reaction = _hint_.myReactions.get(note.id);
			if (reaction) {
				return this.reactionService.convertLegacyReaction(reaction);
			} else {
				return undefined;
			}
		}

		const reactionsCount = Object.values(note.reactions).reduce((a, b) => a + b, 0);
		if (reactionsCount === 0) return undefined;
		if (note.reactionAndUserPairCache && reactionsCount <= note.reactionAndUserPairCache.length) {
			const pair = note.reactionAndUserPairCache.find(p => p.startsWith(meId));
			if (pair) {
				return this.reactionService.convertLegacyReaction(pair.split('/')[1]);
			} else {
				return undefined;
			}
		}

		// パフォーマンスのためノートが作成されてから2秒以上経っていない場合はリアクションを取得しない
		if (this.idService.parse(note.id).date.getTime() + 2000 > Date.now()) {
			return undefined;
		}

		const reaction = await this.noteReactionsRepository.findOneBy({
			userId: meId,
			noteId: note.id,
		});

		if (reaction) {
			return this.reactionService.convertLegacyReaction(reaction.reaction);
		}

		return undefined;
	}

	@bindThis
	public async isVisibleForMe(note: MiNote, meId: MiUser['id'] | null): Promise<boolean> {
		// This code must always be synchronized with the checks in QueryService.generateVisibilityQuery.
		// visibility が specified かつ自分が指定されていなかったら非表示
		if (note.visibility === 'specified') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else {
				// 指定されているかどうか
				return note.visibleUserIds.some(id => meId === id);
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (note.visibility === 'followers') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else if (note.reply && (meId === note.reply.userId)) {
				// 自分の投稿に対するリプライ
				return true;
			} else if (note.mentions && note.mentions.some(id => meId === id)) {
				// 自分へのメンション
				return true;
			} else {
				// フォロワーかどうか
				const [following, user] = await Promise.all([
					this.followingsRepository.count({
						where: {
							followeeId: note.userId,
							followerId: meId,
						},
						take: 1,
					}),
					this.usersRepository.findOneByOrFail({ id: meId }),
				]);

				/* If we know the following, everyhting is fine.

				But if we do not know the following, it might be that both the
				author of the note and the author of the like are remote users,
				in which case we can never know the following. Instead we have
				to assume that the users are following each other.
				*/
				return following > 0 || (note.userHost != null && user.host != null);
			}
		}

		return true;
	}

	@bindThis
	public async packAttachedFiles(
		fileIds: MiNote['fileIds'],
		packedFiles: Map<MiNote['fileIds'][number], Packed<'DriveFile'> | null>,
		me: { id: MiUser['id'] } | null | undefined,
	): Promise<Packed<'DriveFile'>[]> {
		const missingIds = [];
		for (const id of fileIds) {
			if (!packedFiles.has(id)) missingIds.push(id);
		}
		if (missingIds.length) {
			const additionalMap = await this.driveFileEntityService.packManyByIdsMap(missingIds, me);
			for (const [k, v] of additionalMap) {
				packedFiles.set(k, v);
			}
		}
		return fileIds.map(id => packedFiles.get(id)).filter(x => x != null);
	}

	@bindThis
	private async extractNoteDimension(
		note: MiNote | MiNoteWithDimension,
		noteDimensions?: ReadonlyMap<MiNote['id'], number | null | undefined>,
	): Promise<number | undefined> {
		if (typeof (note as MiNoteWithDimension).dimension === 'number') {
			return (note as MiNoteWithDimension).dimension;
		}

		const cachedDimension = noteDimensions?.has(note.id)
			? noteDimensions.get(note.id)
			: await this.cacheService.noteDimensionCache.get(note.id);
		if (typeof cachedDimension === 'number') return cachedDimension;

		return undefined;
	}

	@bindThis
	private async shouldDeliverByDimensionPreview(
		note: MiNote | MiNoteWithDimension,
		viewerDimension: number | null,
		viewerId: MiUser['id'] | null,
		noteDimensions?: ReadonlyMap<MiNote['id'], number | null | undefined>,
	): Promise<boolean> {
		if (viewerDimension == null) return true;

		if (viewerId) {
			if (note.mentions?.includes(viewerId)) return true;
			if (note.visibleUserIds?.includes(viewerId)) return true;
			if (note.reply?.userId === viewerId) return true;
			if (note.renote?.userId === viewerId) return true;
		}

		const isVisible = (targetDimension: number) => {
			if (targetDimension === 0) return viewerDimension === 0;
			if (viewerDimension === 0) return targetDimension < 1000;
			return viewerDimension === targetDimension;
		};

		const dimension = await this.extractNoteDimension(note, noteDimensions);
		if (isVisible(typeof dimension === 'number' ? dimension : 0)) return true;

		if (note.renoteId != null && note.renote == null) return true;

		if (note.renote) {
			const renoteDimension = await this.extractNoteDimension(note.renote, noteDimensions);
			if (isVisible(typeof renoteDimension === 'number' ? renoteDimension : 0)) return true;
		}

		return false;
	}

	@bindThis
	public async pack(
		src: MiNote['id'] | MiNote,
		me: { id: MiUser['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
			skipLanguageCheck?: boolean;
			withReactionAndUserPairCache?: boolean;
			viewerDimension?: number | null;
			_hint_?: {
				bufferedReactions: Map<MiNote['id'], { deltas: Record<string, number>; pairs: ([MiUser['id'], string])[] }> | null;
				myReactions: Map<MiNote['id'], string | null>;
				packedFiles: Map<MiNote['fileIds'][number], Packed<'DriveFile'> | null>;
				packedUsers: Map<MiUser['id'], Packed<'UserLite'>>;
				userLanguages?: LanguageReads;
				channels?: ReadonlyMap<MiChannel['id'], MiChannel | null>;
				prefetchedEmojiNotes?: ReadonlySet<MiNote>;
				noteDimensions?: ReadonlyMap<MiNote['id'], number | null | undefined>;
			};
		},
	): Promise<Packed<'Note'>> {
		const opts = Object.assign({
			detail: true,
			skipHide: false,
			withReactionAndUserPairCache: false,
		}, options);

		const meId = me ? me.id : null;
		const note = typeof src === 'object' ? src : await this.noteLoader.load(src);

		if (!opts.skipLanguageCheck && meId && !(await this.isLanguageVisibleToMe(note, meId, opts._hint_?.userLanguages))) {
			throw new IdentifiableError('ab3e8c80-9d5b-4fb8-9ee0-089ed96d07e0', 'Note language is not visible for you.');
		}

		if (opts?.viewerDimension != null) {
			const viewerDimension = normalizeDimension(opts.viewerDimension, this.meta.dimensions ?? 1);
			if (!(await this.shouldDeliverByDimensionPreview(note, viewerDimension, meId, opts._hint_?.noteDimensions))) {
				throw new IdentifiableError('b74b13d0-49ee-4eac-a75a-48247c16d17a', 'Note is not visible in this dimension.');
			}
		}

		const host = note.userHost;

		const bufferedReactions = opts._hint_?.bufferedReactions != null
			? (opts._hint_.bufferedReactions.get(note.id) ?? { deltas: {}, pairs: [] })
			: this.meta.enableReactionsBuffering
				? await this.reactionsBufferingService.get(note.id)
				: { deltas: {}, pairs: [] };
		const reactions = this.reactionService.convertLegacyReactions(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions.deltas ?? {}));

		const reactionAndUserPairCache = note.reactionAndUserPairCache.concat(bufferedReactions.pairs.map(x => x.join('/')));

		let text = note.text;

		if (note.name && (note.url ?? note.uri)) {
			text = `【${note.name}】\n${(note.text ?? '').trim()}\n\n${note.url ?? note.uri}`;
		}

		let channel = note.channelId ? note.channel : null;
		if (note.channelId && !channel) {
			const channels = opts._hint_?.channels;
			channel = channels?.has(note.channelId)
				? channels.get(note.channelId) ?? null
				: await this.channelsRepository.findOneBy({ id: note.channelId });
		}

		const dimension = await this.extractNoteDimension(note, opts._hint_?.noteDimensions);

		const reactionEmojiNames = Object.keys(reactions)
			.filter(x => x.startsWith(':') && x.includes('@') && !x.includes('@.')) // リモートカスタム絵文字のみ
			.map(x => this.reactionService.decodeReaction(x).reaction.replaceAll(':', ''));
		if (!opts._hint_?.prefetchedEmojiNotes?.has(note)) {
			await this.customEmojiService.prefetchEmojis(this.aggregateNoteEmojis([note]));
		}
		const packedFiles = options?._hint_?.packedFiles;
		const packedUsers = options?._hint_?.packedUsers;

		const packed: Packed<'Note'> = await awaitAll({
			id: note.id,
			createdAt: this.idService.parse(note.id).date.toISOString(),
			userId: note.userId,
			user: packedUsers?.get(note.userId) ?? await this.userEntityService.pack(note.user ?? note.userId, me),
			text: text,
			cw: note.cw,
			visibility: note.visibility,
			localOnly: note.localOnly,
			dimension: dimension,
			reactionAcceptance: note.reactionAcceptance,
			visibleUserIds: note.visibility === 'specified' ? note.visibleUserIds : undefined,
			renoteCount: note.renoteCount,
			repliesCount: note.repliesCount,
			reactionCount: Object.values(reactions).reduce((a, b) => a + b, 0),
			reactions: reactions,
			reactionEmojis: this.customEmojiService.populateEmojis(reactionEmojiNames, host),
			reactionAndUserPairCache: opts.withReactionAndUserPairCache ? reactionAndUserPairCache : undefined,
			emojis: host != null ? this.customEmojiService.populateEmojis(note.emojis, host) : undefined,
			tags: note.tags.length > 0 ? note.tags : undefined,
			fileIds: note.fileIds,
			files: packedFiles != null ? this.packAttachedFiles(note.fileIds, packedFiles, me) : this.driveFileEntityService.packManyByIds(note.fileIds, me),
			replyId: note.replyId,
			renoteId: note.renoteId,
			channelId: note.channelId ?? undefined,
			channel: channel ? {
				id: channel.id,
				name: channel.name,
				color: channel.color,
				isSensitive: channel.isSensitive,
				allowRenoteToExternal: channel.allowRenoteToExternal,
				userId: channel.userId,
			} : undefined,
			mentions: note.mentions.length > 0 ? note.mentions : undefined,
			hasPoll: note.hasPoll || undefined,
			uri: note.uri ?? undefined,
			url: note.url ?? undefined,

			...(opts.detail ? {
				clippedCount: note.clippedCount,

				// そもそもJOINしていない場合はundefined、JOINしたけど存在していなかった場合はnullで区別される
				reply: (note.replyId && note.reply === null) ? null : note.replyId ? nullIfEntityNotFound(this.pack(note.reply ?? note.replyId, me, {
					detail: false,
					skipHide: opts.skipHide,
					skipLanguageCheck: true,
					viewerDimension: null,
					withReactionAndUserPairCache: opts.withReactionAndUserPairCache,
					_hint_: options?._hint_,
				})) : undefined,

				// そもそもJOINしていない場合はundefined、JOINしたけど存在していなかった場合はnullで区別される
				renote: (note.renoteId && note.renote === null) ? null : note.renoteId ? nullIfEntityNotFound(this.pack(note.renote ?? note.renoteId, me, {
					detail: true,
					skipHide: opts.skipHide,
					skipLanguageCheck: true,
					viewerDimension: null,
					withReactionAndUserPairCache: opts.withReactionAndUserPairCache,
					_hint_: options?._hint_,
				})) : undefined,

				poll: note.hasPoll ? this.populatePoll(note, meId) : undefined,

				...(meId && Object.keys(reactions).length > 0 ? {
					myReaction: this.populateMyReaction({
						id: note.id,
						reactions: reactions,
						reactionAndUserPairCache: reactionAndUserPairCache,
					}, meId, options?._hint_),
				} : {}),
			} : {}),
		});

		if (opts?.viewerDimension != null) {
			const viewerDimension = normalizeDimension(opts.viewerDimension, this.meta.dimensions ?? 1);
			if (!shouldDeliverByDimension(packed, viewerDimension, meId)) {
				throw new IdentifiableError('b74b13d0-49ee-4eac-a75a-48247c16d17a', 'Note is not visible in this dimension.');
			}
		}

		this.treatVisibility(packed);

		if (!opts.skipHide && (await this.shouldHideNote(packed, meId))) {
			this.hideNote(packed);
		}

		return packed;
	}

	@bindThis
	public async packMany(
		notes: MiNote[],
		me: { id: MiUser['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
			viewerDimension?: number | null;
		},
	) : Promise<Packed<'Note'>[]> {
		if (notes.length === 0) return [];

		const bufferedReactions = this.meta.enableReactionsBuffering ? await this.reactionsBufferingService.getMany([...getAppearNoteIds(notes)]) : null;

		const meId = me ? me.id : null;
		const myReactionsMap = new Map<MiNote['id'], string | null>();
		if (meId) {
			const idsNeedFetchMyReaction = new Set<MiNote['id']>();

			// パフォーマンスのためノートが作成されてから2秒以上経っていない場合はリアクションを取得しない
			const oldId = this.idService.gen(Date.now() - 2000);

			for (const note of notes) {
				if (isPureRenote(note)) {
					const reactionsCount = Object.values(this.reactionsBufferingService.mergeReactions(note.renote.reactions, bufferedReactions?.get(note.renote.id)?.deltas ?? {})).reduce((a, b) => a + b, 0);
					if (reactionsCount === 0) {
						myReactionsMap.set(note.renote.id, null);
					} else if (reactionsCount <= note.renote.reactionAndUserPairCache.length + (bufferedReactions?.get(note.renote.id)?.pairs.length ?? 0)) {
						const pairInBuffer = bufferedReactions?.get(note.renote.id)?.pairs.find(p => p[0] === meId);
						if (pairInBuffer) {
							myReactionsMap.set(note.renote.id, pairInBuffer[1]);
						} else {
							const pair = note.renote.reactionAndUserPairCache.find(p => p.startsWith(meId));
							myReactionsMap.set(note.renote.id, pair ? pair.split('/')[1] : null);
						}
					} else {
						idsNeedFetchMyReaction.add(note.renote.id);
					}
				} else {
					if (note.id < oldId) {
						const reactionsCount = Object.values(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions?.get(note.id)?.deltas ?? {})).reduce((a, b) => a + b, 0);
						if (reactionsCount === 0) {
							myReactionsMap.set(note.id, null);
						} else if (reactionsCount <= note.reactionAndUserPairCache.length + (bufferedReactions?.get(note.id)?.pairs.length ?? 0)) {
							const pairInBuffer = bufferedReactions?.get(note.id)?.pairs.find(p => p[0] === meId);
							if (pairInBuffer) {
								myReactionsMap.set(note.id, pairInBuffer[1]);
							} else {
								const pair = note.reactionAndUserPairCache.find(p => p.startsWith(meId));
								myReactionsMap.set(note.id, pair ? pair.split('/')[1] : null);
							}
						} else {
							idsNeedFetchMyReaction.add(note.id);
						}
					} else {
						myReactionsMap.set(note.id, null);
					}
				}
			}

			const myReactions = idsNeedFetchMyReaction.size > 0 ? await this.noteReactionsRepository.findBy({
				userId: meId,
				noteId: In(Array.from(idsNeedFetchMyReaction)),
			}) : [];

			const fetchedReactions = new Map(myReactions.map(({ noteId, reaction }) => [noteId, reaction]));
			for (const id of idsNeedFetchMyReaction) {
				myReactionsMap.set(id, fetchedReactions.get(id) ?? null);
			}
		}

		const notesWithRelations = new Set(notes.flatMap(note => [note, note.renote, note.reply]).filter(isNotNull));
		await this.customEmojiService.prefetchEmojis(this.aggregateNoteEmojis([...notesWithRelations]));
		// TODO: 本当は renote とか reply がないのに renoteId とか replyId があったらここで解決しておく
		const fileIds = [...new Set([...notesWithRelations].flatMap(note => note.fileIds))];
		const packedFiles = fileIds.length > 0 ? await this.driveFileEntityService.packManyByIdsMap(fileIds, me) : new Map();
		const users = new Map<MiUser['id'], MiUser | string>();
		for (const note of notes) {
			for (const user of [
				note.user ?? note.userId,
				note.reply?.user ?? note.reply?.userId ?? note.replyUserId,
				note.renote?.user ?? note.renote?.userId ?? note.renoteUserId,
			]) {
				if (user == null) continue;
				const id = typeof user === 'string' ? user : user.id;
				const existingUser = users.get(id);
				if (existingUser == null || typeof existingUser === 'string') users.set(id, user);
			}
		}
		const packedUsers = await this.userEntityService.packMany([...users.values()], me)
			.then(users => new Map(users.map(u => [u.id, u])));

		const dimensionIds = new Set<MiNote['id']>();
		for (const note of notesWithRelations) {
			if (typeof (note as MiNoteWithDimension).dimension !== 'number') dimensionIds.add(note.id);
			if (note.renote === undefined && note.renoteId != null) dimensionIds.add(note.renoteId);
		}
		let noteDimensions: ReadonlyMap<MiNote['id'], number | null | undefined> | undefined;
		try {
			noteDimensions = await this.cacheService.noteDimensionCache.getMany([...dimensionIds]);
		} catch {
			// Keep per-note failure handling when the batch read or decoding fails.
		}

		const channels = new Map<MiChannel['id'], MiChannel | null>();
		for (const note of options?.detail === false ? notes : notesWithRelations) {
			if (note.channelId && !note.channel) channels.set(note.channelId, null);
		}
		if (channels.size > 0) {
			try {
				const rows = await this.channelsRepository.find({
					where: { id: In([...channels.keys()]) },
					select: { id: true, name: true, color: true, isSensitive: true, allowRenoteToExternal: true, userId: true },
				});
				for (const row of rows) channels.set(row.id, row);
			} catch {
				// Retry individually so one unavailable channel only affects its own notes.
				channels.clear();
			}
		}

		const userLanguages: LanguageReads = new Map();
		const packed = (await Promise.allSettled(notes.map(n => this.pack(n, me, {
			...options,
			skipHide: true,
			_hint_: {
				bufferedReactions,
				myReactions: myReactionsMap,
				packedFiles,
				packedUsers,
				userLanguages,
				channels,
				prefetchedEmojiNotes: notesWithRelations,
				noteDimensions,
			},
		}))))
			.filter(result => result.status === 'fulfilled')
			.map(result => (result as PromiseFulfilledResult<Packed<'Note'>>).value);

		if (!options?.skipHide) {
			// Include replies and renotes loaded during packing, after visibility conversion.
			const packedNotes = [...packed];
			for (const note of packedNotes) {
				if (note.reply) packedNotes.push(note.reply);
				if (note.renote) packedNotes.push(note.renote);
			}

			const shouldHide = await this.shouldHideNotes(packedNotes, meId);
			for (const [i, note] of packedNotes.entries()) {
				if (shouldHide[i]) this.hideNote(note);
			}
		}

		return packed;
	}

	@bindThis
	public aggregateNoteEmojis(notes: MiNote[]) {
		let emojis: { name: string | null; host: string | null; }[] = [];
		for (const note of notes) {
			emojis = emojis.concat(note.emojis
				.map(e => this.customEmojiService.parseEmojiStr(e, note.userHost)));
			if (note.renote) {
				emojis = emojis.concat(note.renote.emojis
					.map(e => this.customEmojiService.parseEmojiStr(e, note.renote!.userHost)));
				if (note.renote.user) {
					emojis = emojis.concat(note.renote.user.emojis
						.map(e => this.customEmojiService.parseEmojiStr(e, note.renote!.userHost)));
				}
			}
			const customReactions = Object.keys(note.reactions).map(x => this.reactionService.decodeReaction(x)).filter(x => x.name != null) as typeof emojis;
			emojis = emojis.concat(customReactions);
			if (note.user) {
				emojis = emojis.concat(note.user.emojis
					.map(e => this.customEmojiService.parseEmojiStr(e, note.userHost)));
			}
		}
		return emojis.filter(x => x.name != null && x.host != null) as { name: string; host: string; }[];
	}

	@bindThis
	private findNoteOrFail(id: string): Promise<MiNote> {
		return this.notesRepository.findOneOrFail({
			where: { id },
			relations: {
				user: true,
				renote: true,
				reply: true,
			},
		});
	}

	@bindThis
	public async fetchDiffs(noteIds: MiNote['id'][]) {
		if (noteIds.length === 0) return [];

		const notes = await this.notesRepository.find({
			where: {
				id: In(noteIds),
			},
			select: {
				id: true,
				userHost: true,
				reactions: true,
				reactionAndUserPairCache: true,
			},
		});

		const bufferedReactionsMap = this.meta.enableReactionsBuffering ? await this.reactionsBufferingService.getMany(noteIds) : null;

		const packings = notes.map(note => {
			const bufferedReactions = bufferedReactionsMap?.get(note.id);
			//const reactionAndUserPairCache = note.reactionAndUserPairCache.concat(bufferedReactions.pairs.map(x => x.join('/')));

			const reactions = this.reactionService.convertLegacyReactions(this.reactionsBufferingService.mergeReactions(note.reactions, bufferedReactions?.deltas ?? {}));

			const reactionEmojiNames = Object.keys(reactions)
				.filter(x => x.startsWith(':') && x.includes('@') && !x.includes('@.')) // リモートカスタム絵文字のみ
				.map(x => this.reactionService.decodeReaction(x).reaction.replaceAll(':', ''));

			return this.customEmojiService.populateEmojis(reactionEmojiNames, note.userHost).then(reactionEmojis => ({
				id: note.id,
				reactions,
				reactionEmojis,
			}));
		});

		return await Promise.all(packings);
	}
}
