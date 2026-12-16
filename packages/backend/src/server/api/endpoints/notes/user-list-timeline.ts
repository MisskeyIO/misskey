/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { Brackets } from 'typeorm';
import type { MiMeta, MiNote, MiUserList, NotesRepository, UserListMembershipsRepository, UserListsRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import ActiveUsersChart from '@/core/chart/charts/active-users.js';
import { DI } from '@/di-symbols.js';
import { IdService } from '@/core/IdService.js';
import { QueryService } from '@/core/QueryService.js';
import { MiLocalUser } from '@/models/User.js';
import { FanoutTimelineEndpointService } from '@/core/FanoutTimelineEndpointService.js';
import { ChannelMutingService } from '@/core/ChannelMutingService.js';
import { ApiError } from '../../error.js';
import type { SelectQueryBuilder } from 'typeorm';

export const meta = {
	tags: ['notes', 'lists'],

	requireCredential: true,
	kind: 'read:account',

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Note',
		},
	},

	errors: {
		noSuchList: {
			message: 'No such list.',
			code: 'NO_SUCH_LIST',
			id: '8fb1fbd5-e476-4c37-9fb0-43d55b63a2ff',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		listId: { type: 'string', format: 'misskey:id' },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
		sinceDate: { type: 'integer' },
		untilDate: { type: 'integer' },
		allowPartial: { type: 'boolean', default: false }, // true is recommended but for compatibility false by default
		includeMyRenotes: { type: 'boolean', default: true },
		includeRenotedMyNotes: { type: 'boolean', default: true },
		includeLocalRenotes: { type: 'boolean', default: true },
		withRenotes: { type: 'boolean', default: true },
		withFiles: {
			type: 'boolean',
			default: false,
			description: 'Only show notes that have attached files.',
		},
	},
	required: ['listId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.meta)
		private serverSettings: MiMeta,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.userListsRepository)
		private userListsRepository: UserListsRepository,

		@Inject(DI.userListMembershipsRepository)
		private userListMembershipsRepository: UserListMembershipsRepository,

		private noteEntityService: NoteEntityService,
		private activeUsersChart: ActiveUsersChart,
		private idService: IdService,
		private fanoutTimelineEndpointService: FanoutTimelineEndpointService,
		private queryService: QueryService,
		private channelMutingService: ChannelMutingService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const untilId = ps.untilId ?? (ps.untilDate ? this.idService.gen(ps.untilDate) : null);
			const sinceId = ps.sinceId ?? (ps.sinceDate ? this.idService.gen(ps.sinceDate) : null);

			const list = await this.userListsRepository.findOneBy({
				id: ps.listId,
				userId: me.id,
			});

			if (list == null) {
				throw new ApiError(meta.errors.noSuchList);
			}

			if (!this.serverSettings.enableFanoutTimeline) {
				const timeline = await this.getFromDb(list, {
					untilId,
					sinceId,
					limit: ps.limit,
					includeMyRenotes: ps.includeMyRenotes,
					includeRenotedMyNotes: ps.includeRenotedMyNotes,
					includeLocalRenotes: ps.includeLocalRenotes,
					withFiles: ps.withFiles,
					withRenotes: ps.withRenotes,
				}, me);

				this.activeUsersChart.read(me);

				return await this.noteEntityService.packMany(timeline, me);
			}

			const timeline = await this.fanoutTimelineEndpointService.timeline({
				untilId,
				sinceId,
				limit: ps.limit,
				allowPartial: ps.allowPartial,
				me,
				useDbFallback: this.serverSettings.enableFanoutTimelineDbFallback,
				redisTimelines: ps.withFiles ? [`userListTimelineWithFiles:${list.id}`] : [`userListTimeline:${list.id}`],
				alwaysIncludeMyNotes: true,
				excludePureRenotes: !ps.withRenotes,
				dbFallback: async (untilId, sinceId, limit) => await this.getFromDb(list, {
					untilId,
					sinceId,
					limit,
					includeMyRenotes: ps.includeMyRenotes,
					includeRenotedMyNotes: ps.includeRenotedMyNotes,
					includeLocalRenotes: ps.includeLocalRenotes,
					withFiles: ps.withFiles,
					withRenotes: ps.withRenotes,
				}, me),
			});

			this.activeUsersChart.read(me);

			return timeline;
		});
	}

	private async getFromDb(list: MiUserList, ps: {
		untilId: string | null,
		sinceId: string | null,
		limit: number,
		includeMyRenotes: boolean,
		includeRenotedMyNotes: boolean,
		includeLocalRenotes: boolean,
		withFiles: boolean,
		withRenotes: boolean,
	}, me: MiLocalUser) {
		//#region Construct query
		const notes = this.notesRepository.createQueryBuilder('note')
			.innerJoinAndSelect('note.user', 'user')
			.leftJoinAndSelect('note.reply', 'reply')
			.leftJoinAndSelect('note.renote', 'renote')
			.leftJoinAndSelect('reply.user', 'replyUser')
			.leftJoinAndSelect('renote.user', 'renoteUser');

		const query = this.queryService.makePaginationQuery(notes.clone(), ps.sinceId, ps.untilId)
			.andWhere(new Brackets(qb => {
				qb
					.where('note.replyId IS NULL') // 返信ではない
					.orWhere(new Brackets(qb => {
						qb // 返信だけど投稿者自身への返信
							.where('note.replyId IS NOT NULL')
							.andWhere('note.replyUserId = note.userId');
					}))
					.orWhere(new Brackets(qb => {
						qb // 返信だけど自分宛ての返信
							.where('note.replyId IS NOT NULL')
							.andWhere('note.replyUserId = :meId', { meId: me.id });
					}))
					.orWhere(new Brackets(qb => {
						qb // 返信だけどwithRepliesがtrueの場合
							.where('note.replyId IS NOT NULL')
							.andWhere('"membership"."withReplies" = true');
					}));
			}));

		this.queryService.generateVisibilityQuery(query, me);
		this.queryService.generateBaseNoteFilteringQuery(query, me);
		this.queryService.generateMutedUserRenotesQueryForNotes(query, me);

		// -- ミュートされたチャンネルのリノート対策
		const mutedChannelIds = await this.channelMutingService
			.list({ requestUserId: me.id }, { idOnly: true })
			.then(x => x.map(x => x.id));
		if (mutedChannelIds.length > 0) {
			query
				.andWhere(new Brackets(qb => {
					qb
						.where('note.channelId IS NULL')
						.orWhere('note.channelId NOT IN (:...mutedChannelIds)', { mutedChannelIds });
				}))
				.andWhere(new Brackets(qb => {
					qb.orWhere('note.renoteChannelId IS NULL')
						.orWhere('note.renoteChannelId NOT IN (:...mutedChannelIds)', { mutedChannelIds });
				}));
		}

		if (ps.includeMyRenotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.userId != :meId', { meId: me.id });
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere('note.text IS NOT NULL');
				qb.orWhere('note.fileIds != \'{}\'');
				qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
			}));
		}

		if (ps.includeRenotedMyNotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.renoteUserId != :meId', { meId: me.id });
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere('note.text IS NOT NULL');
				qb.orWhere('note.fileIds != \'{}\'');
				qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
			}));
		}

		if (ps.includeLocalRenotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.renoteUserHost IS NOT NULL');
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere('note.text IS NOT NULL');
				qb.orWhere('note.fileIds != \'{}\'');
				qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
			}));
		}

		if (ps.withRenotes === false) {
			query.andWhere(new Brackets(qb => {
				qb.orWhere('note.renoteId IS NULL');
				qb.orWhere(new Brackets(qb => {
					qb.orWhere('note.text IS NOT NULL');
					qb.orWhere('note.fileIds != \'{}\'');
					qb.orWhere('0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)');
				}));
			}));
		}

		if (ps.withFiles) {
			query.andWhere('note.fileIds != \'{}\'');
		}
		//#endregion

		// 最新ページ、狭い範囲、添付限定の検索は従来のSQLを使う。添付のないメンバーごとに履歴を走査しない。
		const useDirectQuery = ps.sinceId
			? this.isNarrowRange(ps.sinceId, ps.untilId)
			: !ps.untilId;
		if (useDirectQuery || ps.withFiles) {
			return await this.joinMemberships(query, list.id).limit(ps.limit).getMany();
		}

		const order = ps.sinceId && !ps.untilId ? 'ASC' : 'DESC';
		// 各メンバーからIDだけを先読みし、リスト全体で先頭2ページ分に絞って表示条件を確認する。
		const candidateLimit = ps.limit * 2;
		const ids = this.notesRepository.createQueryBuilder('candidate').select('candidate.id');
		this.queryService.makePaginationQuery(ids, ps.sinceId, ps.untilId);
		const candidates = this.firstIdsPerMember(list.id, ids.clone(), order, candidateLimit);
		const { entities, raw } = await this.joinMemberships(query.clone(), list.id)
			.addCommonTableExpression(candidates, 'candidates')
			.andWhere('note.id = ANY(ARRAY(SELECT "noteId" FROM candidates))')
			.addSelect('(SELECT COUNT(*) FROM candidates)', 'candidateCount')
			.limit(ps.limit)
			.getRawAndEntities<{ candidateCount: string }>();

		if (entities.length === ps.limit || (raw.length > 0 && Number(raw[0].candidateCount) < candidateLimit)) {
			return entities;
		}
		if (raw.length === 0) {
			// 表示行がなければ候補数も返らないので、範囲内に投稿があるかだけ確認する。
			const firstCandidate = await this.firstIdsPerMember(list.id, ids, order, 1).getRawMany();
			if (firstCandidate.length === 0) return [];
		}

		// 同じ順序で絞ると、全体の先頭 limit 件は各メンバーの表示可能な先頭 limit 件に含まれる。
		const page = this.firstIdsPerMember(list.id, query.select('note.id'), order, ps.limit);

		// 先読みで確定できなかった場合も、ページ全体をこのSQLのスナップショットから取得する。
		return await notes
			.where(`note.id = ANY(ARRAY(${page.getQuery()}))`)
			.setParameters(page.getParameters())
			.orderBy('note.id', order)
			.getMany();
	}

	private isNarrowRange(sinceId: string, untilId: string | null): boolean {
		try {
			const start = this.idService.parse(sinceId).date.getTime();
			if (!untilId) return start > Date.now() - 60 * 1000;
			const span = this.idService.parse(untilId).date.getTime() - start;
			return span >= 0 && span < 60 * 1000;
		} catch {
			// 日時に変換できないIDも、DB上のID範囲としてはそのまま扱う。
			return false;
		}
	}

	private joinMemberships(query: SelectQueryBuilder<MiNote>, listId: MiUserList['id']) {
		return query.innerJoin(this.userListMembershipsRepository.metadata.targetName, 'membership', 'membership.userId = note.userId')
			.andWhere('membership.userListId = :userListId', { userListId: listId });
	}

	private firstIdsPerMember(
		listId: MiUserList['id'],
		notes: SelectQueryBuilder<MiNote>,
		order: 'ASC' | 'DESC',
		limit: number,
	) {
		// (userId, id) の複合インデックスでメンバーごとの範囲を検索する。
		notes.andWhere(`${notes.alias}.userId = "membership"."userId"`).limit(limit);
		return this.userListMembershipsRepository.createQueryBuilder('membership')
			.select(`unnest(ARRAY(${notes.getQuery()}))`, 'noteId')
			.where('membership.userListId = :userListId', { userListId: listId })
			.setParameters(notes.getParameters())
			.orderBy('"noteId"', order)
			.limit(limit);
	}
}
